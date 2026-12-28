/**
 * MyBusinessHub — API + static app server
 * Storage: PostgreSQL (any host) via DATABASE_URL.  Node 18+, one dependency: pg.
 */
'use strict';
/* Every business is on Kenya time (EAT, UTC+3, no daylight saving). Set before any Date is used so today(), trial dates,
   order dates and backup file names follow Kenya's calendar even on a UTC host. Stored timestamps stay UTC instants. */
process.env.TZ = 'Africa/Nairobi';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool } = require('pg');

/* Optional email (recovery codes). Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM (and SMTP_SECURE=true for port 465). Without it, the admin gives the code. */
const MAIL_ON = !!process.env.SMTP_HOST;
let _mailer = null;
async function sendMail(to, subject, text) {
  if (!MAIL_ON) return false;
  try {
    if (!_mailer) {
      const nm = require('nodemailer');
      _mailer = nm.createTransport({
        host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: process.env.SMTP_SECURE === 'true',
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined
      });
    }
    await _mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text });
    return true;
  } catch (e) { console.warn('mail failed:', e.message); return false; }
}

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3847;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');

// Set BACKUP_DIR to a persistent volume path on Railway/Render, otherwise backups vanish on redeploy.
const BACKUP_ROOT = process.env.BACKUP_DIR ? path.resolve(process.env.BACKUP_DIR) : path.join(ROOT, 'data', 'businesshub');
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP) || 14); // newest files kept per business

function safeEmailDir(email) {
  return String(email || 'unknown').toLowerCase().replace(/[^a-z0-9@._+-]/g, '_').slice(0, 120);
}
function ensureBackupDir(email) {
  const dir = path.join(BACKUP_ROOT, safeEmailDir(email));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function writeBusinessBackupFile(email, business) {
  const dir = ensureBackupDir(email);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${String(business.name || 'business').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${stamp}.json`;
  const filePath = path.join(dir, name);
  const payload = {
    type: 'businesshub_business_backup',
    version: 3,
    folder: 'businesshub',
    email,
    exportedAt: new Date().toISOString(),
    business
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
  try { // retention: keep only the newest BACKUP_KEEP files of this business
    const prefix = name.slice(0, name.length - stamp.length - 6);
    fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).sort().reverse()
      .slice(BACKUP_KEEP).forEach((f) => fs.unlinkSync(path.join(dir, f)));
  } catch (e) { /* pruning is best-effort */ }
  return { filePath, name, dir, relative: path.join('businesshub', safeEmailDir(email), name) };
}
async function emailBackupOptional(to, subject, text, filename, jsonContent) {
  const key = process.env.RESEND_API_KEY || '';
  const from = process.env.BACKUP_FROM_EMAIL || 'BusinessHub <onboarding@resend.dev>';
  if (!key) return { sent: false, reason: 'RESEND_API_KEY not set — backup saved on server only' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text,
        attachments: [{ filename, content: Buffer.from(jsonContent).toString('base64') }]
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { sent: false, reason: data.message || ('HTTP ' + res.status) };
    return { sent: true, id: data.id };
  } catch (e) {
    return { sent: false, reason: String(e.message || e) };
  }
}


const SESSION_DAYS = 30;
const MAX_BODY = 10 * 1024 * 1024;
const MIN_PASSWORD = 8;
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (e.g. postgres://user:pass@host:5432/dbname)');
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10
});
pool.on('error', (e) => console.error('pg pool error', e.message));

const DEFAULT_PLANS = {
  FREE: { name: 'Free', price: 0, installFee: 1000, annual: 0, bizLimit: 1, workers: 1, products: 50, branches: 1, onlineStore: false, ai: false, label: 'Free · trial / limited' },
  STARTER: { name: 'Starter', price: 800, installFee: 1000, quarterly: 2200, annual: 8000, bizLimit: 1, workers: 3, products: 500, branches: 1, onlineStore: false, ai: false, label: 'Starter · KES 800/mo' },
  PRO: { name: 'Professional', price: 1500, installFee: 1000, quarterly: 4000, annual: 15000, bizLimit: 3, workers: 10, products: 5000, branches: 3, onlineStore: true, ai: true, label: 'Professional · KES 1,500/mo' },
  BUSINESS: { name: 'Business', price: 4500, installFee: 1000, quarterly: 12000, annual: 45000, bizLimit: 10, workers: 50, products: 50000, branches: 10, onlineStore: true, ai: true, label: 'Business · KES 4,500/mo' },
  ENTERPRISE: { name: 'Enterprise', price: 0, installFee: 1000, quarterly: 0, annual: 0, bizLimit: 99, workers: 999, products: 999999, branches: 99, onlineStore: true, ai: true, label: 'Enterprise · custom' }
};
function mergePlans(stored) {
  const base = JSON.parse(JSON.stringify(DEFAULT_PLANS));
  if (!stored || typeof stored !== 'object') return base;
  Object.keys(stored).forEach((k) => {
    base[k] = Object.assign({}, base[k] || {}, stored[k]);
  });
  return base;
}
const DEFAULT_PLATFORM = {
  company: 'MyBusinessHub', ownerName: '', phone: '', email: '', address: '', city: 'Nairobi',
  country: 'Kenya', mpesaTill: '', paybill: '', bankName: '', bankAccount: '', supportEmail: '', website: '', notes: ''
};
const DEFAULT_MARKETPLACE = {
  commissionEnabled: true,
  commissionPercent: 2.5,          // default % of order subtotal (ex delivery)
  commissionMinKes: 0,             // minimum commission per order
  commissionMaxKes: 0,             // 0 = no max
  commissionOnDeliveryFee: false,  // charge % on delivery fee too
  planRates: {},                   // optional { PRO: 2, BUSINESS: 1.5 }
  payoutNotes: 'Commission is recorded on marketplace orders. Settle with sellers per your agreement.',
  merchantFeedEnabled: true
};

async function appendPlatformAudit(entry) {
  try {
    let row = null;
    await updateCfg('auditLogs', [], async (logs) => {
    row = {
      id: uid(),
      at: new Date().toISOString(),
      action: entry.action || 'event',
      detail: entry.detail || '',
      user: entry.user || 'system',
      businessId: entry.businessId || null,
      businessName: entry.businessName || null,
      clientEmail: entry.clientEmail || null,
      source: entry.source || 'platform'
    };
    logs.unshift(row);
    return { value: logs.slice(0, 5000) };
    });
    return row;
  } catch (e) {
    console.warn('audit', e.message);
  }
}

/* ========== Algorithm 4: Conflict-Aware Offline Transaction Merge (COTM) ==========
 * Multiple POS devices may sell offline. On reconnect we merge by:
 *  - unique transaction id + idempotencyKey (never duplicate a sale)
 *  - deviceId + deviceSeq (ordering within a device)
 *  - clientTs / eventAt (wall-clock on the device)
 * Safe conflicts auto-resolve (union of distinct sales, max counters).
 * Sensitive conflicts (stock oversell, reused payment ref) are flagged in cotmConflicts
 * and never silently overwrite an existing financial record.
 */
const COTM_CONFLICT_MAX = 500;
const COTM_ORDER_MAX = 20000;

function cotmOrderKey(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.idempotencyKey) return 'ik:' + String(o.idempotencyKey);
  if (o.id) return 'id:' + String(o.id);
  if (o.offlineId) return 'oid:' + String(o.offlineId);
  return null;
}

function cotmNormalizeOrder(o) {
  if (!o || typeof o !== 'object') return null;
  const out = { ...o };
  if (!out.id) out.id = out.offlineId || ('cotm-' + sha(JSON.stringify(o)).slice(0, 16));
  if (!out.idempotencyKey) {
    out.idempotencyKey = out.id + '|' + String(out.deviceId || '') + '|' + String(out.deviceSeq || '') + '|' + String(out.number || '');
  }
  if (!out.eventAt) out.eventAt = out.at || out.clientTs || out.date || new Date().toISOString();
  if (!out.clientTs) out.clientTs = out.eventAt;
  return out;
}

/** Prefer the richer / earlier-accepted record; never drop a PAID sale for a draft. */
function cotmPreferOrder(a, b) {
  if (!a) return b;
  if (!b) return a;
  const rank = (o) => {
    let s = 0;
    if (String(o.status || '').toUpperCase() === 'PAID') s += 100;
    if (String(o.status || '').toUpperCase() === 'CREDIT') s += 80;
    if (String(o.status || '').toUpperCase() === 'PENDING') s += 40;
    if (String(o.status || '').toUpperCase() === 'CANCELLED') s += 10;
    if (o.syncedAt) s += 5;
    if (o.serverAcceptedAt) s += 5;
    s += Math.min(20, (o.items || []).length);
    return s;
  };
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra > rb ? a : b;
  // earlier event wins for audit stability
  const ta = Date.parse(a.eventAt || a.clientTs || a.at || 0) || 0;
  const tb = Date.parse(b.eventAt || b.clientTs || b.at || 0) || 0;
  if (ta && tb && ta !== tb) return ta <= tb ? a : b;
  // keep server copy if both equal
  if (a.serverAcceptedAt && !b.serverAcceptedAt) return a;
  if (b.serverAcceptedAt && !a.serverAcceptedAt) return b;
  return a;
}

function cotmPaymentRef(o) {
  if (!o) return '';
  const r = String(o.receipt || o.mpesaCode || o.txCode || '').trim().toUpperCase();
  if (!r) return '';
  // ignore auto cash placeholders
  if (/^(CASH|BANK|CARD|CREDIT)-/i.test(r)) return '';
  return r;
}

/**
 * Merge order arrays idempotently. Returns { orders, conflicts, added }.
 * Financial records are never deleted; duplicates collapse by idempotency key.
 */
function mergeOrdersCotm(existing, incoming, meta) {
  meta = meta || {};
  const map = new Map();
  const byPay = new Map();
  const conflicts = [];
  const now = new Date().toISOString();

  const ingest = (raw, source) => {
    const o = cotmNormalizeOrder(raw);
    if (!o) return;
    const key = cotmOrderKey(o);
    if (!key) return;
    if (map.has(key)) {
      const prev = map.get(key);
      const kept = cotmPreferOrder(prev, o);
      // if both claim different payment refs under same id — sensitive
      const pr = cotmPaymentRef(prev), nr = cotmPaymentRef(o);
      if (pr && nr && pr !== nr) {
        conflicts.push({
          id: 'pay-' + sha(key + pr + nr).slice(0, 12),
          type: 'payment_ref_mismatch',
          severity: 'high',
          at: now,
          orderKey: key,
          orderNumber: kept.number || prev.number || o.number,
          detail: 'Same transaction identity has two different payment references',
          refs: [pr, nr],
          sources: [source, prev._cotmSource || 'existing'],
          status: 'open'
        });
      }
      kept._cotmSource = source;
      if (!kept.serverAcceptedAt && source === 'server') kept.serverAcceptedAt = now;
      map.set(key, kept);
      return;
    }
    // cross-key payment reuse (e.g. same M-Pesa code on two sales)
    const pay = cotmPaymentRef(o);
    if (pay) {
      if (byPay.has(pay)) {
        const other = byPay.get(pay);
        if (cotmOrderKey(other) !== key) {
          conflicts.push({
            id: 'duppay-' + sha(pay + key).slice(0, 12),
            type: 'duplicate_payment_ref',
            severity: 'high',
            at: now,
            orderKey: key,
            orderNumber: o.number,
            detail: 'Payment reference already used on another sale',
            refs: [pay],
            otherOrder: other.number || other.id,
            status: 'open'
          });
        }
      } else {
        byPay.set(pay, o);
      }
    }
    if (source === 'incoming' && !o.serverAcceptedAt) o.serverAcceptedAt = now;
    o._cotmSource = source;
    map.set(key, o);
  };

  (Array.isArray(existing) ? existing : []).forEach((o) => ingest(o, 'server'));
  const before = map.size;
  (Array.isArray(incoming) ? incoming : []).forEach((o) => ingest(o, 'incoming'));
  const added = map.size - before;

  const orders = [...map.values()]
    .map((o) => {
      const c = { ...o };
      delete c._cotmSource;
      return c;
    })
    .sort((a, b) => String(b.eventAt || b.date || '').localeCompare(String(a.eventAt || a.date || '')))
    .slice(0, COTM_ORDER_MAX);

  return { orders, conflicts, added };
}

/**
 * Recompute stock from a baseline catalog + all non-cancelled orders.
 * Detects oversell (negative stock) as conflicts for human review while
 * still applying max(0, stock) so the till stays usable.
 */
function reconcileStockCotm(baselineProducts, orders, deletedProducts) {
  const gone = new Set((deletedProducts || []).map((t) => t && t.id).filter(Boolean));
  const stock = new Map();
  const names = new Map();
  (baselineProducts || []).forEach((p) => {
    if (!p || !p.id || gone.has(p.id)) return;
    stock.set(p.id, Number(p.stock) || 0);
    names.set(p.id, p.name || p.id);
  });

  // We cannot reconstruct absolute stock from orders alone without a known baseline.
  // Strategy: treat incoming product stock as device-local snapshots; for conflicts we
  // compare deductions implied by NEW orders only — caller passes newOrders separately.
  return { stock, names };
}

/**
 * Apply stock deductions for orders that are newly introduced in this merge.
 * If a product would go negative, clamp to 0 and raise a stock_oversell conflict.
 */
function applyNewOrderStock(products, newOrders, conflicts, now) {
  if (!Array.isArray(products) || !Array.isArray(newOrders)) return products;
  const byId = new Map(products.map((p) => [p.id, p]));
  newOrders.forEach((o) => {
    if (!o || String(o.status || '').toUpperCase() === 'CANCELLED') return;
    (o.items || []).forEach((it) => {
      const p = byId.get(it.product_id);
      if (!p) return;
      const lp = Number(it.listPrice);
      // the client sends the exact stock used (unit-aware); older clients fall back to the price ratio
      const used = (Number(it.stockUsed) > 0 ? Number(it.stockUsed) : (lp > 0 ? Number(it.qty) * Number(it.price) / lp : Number(it.qty))) || 0;
      if (!(used > 0)) return;
      const before = Number(p.stock) || 0;
      const after = before - used;
      if (after < -1e-9) {
        conflicts.push({
          id: 'stock-' + sha(String(o.id) + '|' + p.id + '|' + String(o.eventAt || '')).slice(0, 12),
          type: 'stock_oversell',
          severity: 'medium',
          at: now || new Date().toISOString(),
          orderKey: cotmOrderKey(o),
          orderNumber: o.number,
          productId: p.id,
          productName: p.name,
          detail: `Stock for "${p.name || p.id}" went negative after offline merge (had ${before}, sale used ${used})`,
          deviceId: o.deviceId || null,
          status: 'open'
        });
      }
      p.stock = Math.max(0, Math.round(after * 1000000) / 1000000);
    });
  });
  return products;
}

/** Identifies the same problem across merges (a duplicate-payment id can differ depending on which sale is read first). */
function cotmConflictSig(c) {
  const refs = (c.refs || []).slice().sort().join(',');
  if (c.type === 'duplicate_payment_ref') return ['dup', refs, ...[String(c.orderNumber), String(c.otherOrder)].sort()].join('|');
  if (c.type === 'payment_ref_mismatch') return ['mis', refs, c.orderKey].join('|');
  return String(c.id);
}

/** Union of conflicts. Once a person resolves one it stays resolved, however often it is detected again. */
function mergeCotmConflicts(existing, detected, fromDevice) {
  const m = new Map();
  const add = (c) => {
    if (!c || !c.id) return;
    const k = cotmConflictSig(c);
    const prev = m.get(k);
    if (!prev) m.set(k, c);
    else if (prev.status !== 'resolved' && c.status === 'resolved') m.set(k, { ...prev, status: 'resolved', resolvedAt: c.resolvedAt, resolvedBy: c.resolvedBy });
  };
  (existing || []).forEach(add);
  (detected || []).forEach(add);
  // from the device only the "resolved" mark is accepted
  (fromDevice || []).forEach((c) => { if (c && c.status === 'resolved' && m.has(cotmConflictSig(c))) add(c); });
  return [...m.values()]
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, COTM_CONFLICT_MAX);
}

/* ---------- business audit log (synced with the business, offline entries included) ---------- */
const AUDIT_BIZ_MAX = 3000;
function cleanAuditEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const t = Date.parse(e.at);
  const at = isNaN(t) ? new Date().toISOString() : new Date(t).toISOString();
  let id = String(e.id || '');
  if (!/^[A-Za-z0-9_.:-]{4,80}$/.test(id)) id = sha(at + '|' + str(e.action, 60) + '|' + str(e.detail, 300) + '|' + str(e.user, 120)).slice(0, 16);
  const out = {
    id, at,
    action: str(e.action, 60) || 'event',
    detail: str(e.detail, 300),
    user: str(e.user, 120),
    role: str(e.role, 20)
  };
  if (e.ref) out.ref = str(e.ref, 60);
  if (e.pub) out.pub = str(e.pub, 120);
  if (e.offline === true) out.offline = true;
  if (e.legacy === true) out.legacy = true;
  return out;
}
// Union by id. Entries already on the server are never changed or removed (an audit trail), so several devices
// that were offline can all upload their entries and a stale device can never wipe them. New entries get syncedAt.
function mergeAuditLogs(existing, incoming) {
  const m = new Map();
  (Array.isArray(existing) ? existing : []).forEach((e) => { if (e && e.id) m.set(e.id, e); });
  const now = new Date().toISOString();
  (Array.isArray(incoming) ? incoming.slice(0, 2000) : []).forEach((raw) => {
    const e = cleanAuditEntry(raw);
    if (!e || m.has(e.id)) return;
    e.syncedAt = now;
    m.set(e.id, e);
  });
  return [...m.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, AUDIT_BIZ_MAX);
}
/* The platform admin must not see invoice numbers or prices of a client's sales. Applied to EVERY row the admin
   audit endpoint returns (stored, derived, old and new), and the admin search runs on the redacted text. */
const SALES_AUDIT_ACTIONS = new Set(['sale', 'refund', 'offline_sale_queued', 'offline_sales_synced', 'online_order', 'marketplace_order', 'invoice', 'order', 'quotation', 'cotm_conflict_resolved', 'cotm_merge']);
function scrubSalesText(s) {
  return String(s == null ? '' : s)
    .replace(/\b[A-Z]{2,6}-[A-Z0-9]{2,}\b/g, '')
    .replace(/\b(?:KES|KSH|Ksh|Kes)\.?\s*[\d,]+(?:\.\d+)?/g, '')
    .replace(/\s*·\s*(?=·|$)/g, '')
    .replace(/\s{2,}/g, ' ').trim();
}
function redactAuditForAdmin(l) {
  const out = { ...l };
  const pub = out.pub;
  delete out.ref; delete out.amount; delete out.pub;
  out.detail = SALES_AUDIT_ACTIONS.has(l.action) ? scrubSalesText(pub || '') : scrubSalesText(l.detail);
  return out;
}

function deriveAuditFromBusinesses(businesses) {
  const logs = [];
  (businesses || []).forEach((b) => {
    const bName = b.name || 'Business';
    const bId = b.id;
    const owner = b.ownerEmail || '';
    const loggedSales = new Set((b.auditLogs || []).filter((e) => e && e.action === 'sale' && e.ref).map((e) => e.ref));
    (b.orders || []).slice(0, 80).forEach((o) => {
      if (o.number && loggedSales.has(o.number)) return; // already has a real audit entry (shown below)
      const nItems = (o.items || []).length;
      logs.push({
        id: 'ord-' + (o.id || o.number),
        at: o.createdAt || o.at || (o.date ? new Date(o.date + 'T12:00:00+03:00').toISOString() : null) || new Date().toISOString(),
        action: o.source === 'marketplace' ? 'marketplace_order' : (o.source === 'online' ? 'online_order' : 'sale'),
        detail: `${bName}: ${o.number || o.id || 'order'} · ${o.total != null ? o.total : ''} · ${o.payment || o.paymentStatus || ''} · ${o.orderStatus || o.status || ''}`,
        pub: `${nItems} item${nItems === 1 ? '' : 's'}${o.payMethod || o.payment ? ' · ' + String(o.payMethod || o.payment).toLowerCase() : ''}`,
        ref: o.number || '',
        user: o.customer || (o.servedBy && (o.servedBy.name || o.servedBy.id)) || owner || 'client',
        businessId: bId,
        businessName: bName,
        clientEmail: owner,
        source: 'business'
      });
    });
    // actions recorded inside the business itself (refunds, shifts, workers, permissions, offline sync...)
    (b.auditLogs || []).forEach((e) => {
      if (!e || !e.id) return;
      logs.push({ ...e, id: 'bl-' + bId + '-' + e.id, businessId: bId, businessName: bName, clientEmail: owner, source: 'business' });
    });
    (b.expenses || []).slice(0, 30).forEach((e) => {
      logs.push({
        id: 'exp-' + (e.id || Math.random()),
        at: e.createdAt || e.date || new Date().toISOString(),
        action: 'expense',
        detail: `${bName}: ${e.category || e.name || 'expense'} · ${e.amount != null ? e.amount : ''}`,
        user: owner || 'client',
        businessId: bId,
        businessName: bName,
        clientEmail: owner,
        source: 'business'
      });
    });
    const loggedWorkers = new Set((b.auditLogs || []).filter((e) => e && e.action === 'worker_added').map((e) => String(e.detail || '').toLowerCase()));
    (b.workers || []).forEach((w) => {
      if (!w.createdAt && !w.id) return;
      if (loggedWorkers.has(String(w.username || '').toLowerCase())) return; // already has a real worker_added entry
      logs.push({
        id: 'wrk-' + w.id,
        at: w.createdAt || b.createdAt || new Date().toISOString(),
        action: 'worker',
        detail: `${bName}: worker ${w.username || w.name || w.id}`,
        user: owner || 'owner',
        businessId: bId,
        businessName: bName,
        clientEmail: owner,
        source: 'business'
      });
    });
    if (b.updatedAt) {
      logs.push({
        id: 'biz-upd-' + bId,
        at: b.updatedAt,
        action: 'business_update',
        detail: `${bName}: profile/data updated`,
        user: owner || 'owner',
        businessId: bId,
        businessName: bName,
        clientEmail: owner,
        source: 'business'
      });
    }
  });
  return logs;
}

async function getMarketplaceCfg() {
  const raw = await getCfg('marketplace', DEFAULT_MARKETPLACE);
  return { ...DEFAULT_MARKETPLACE, ...(raw || {}) };
}
function calcCommission(cfg, plan, subtotal, deliveryFee) {
  if (!cfg || cfg.commissionEnabled === false) return { rate: 0, amount: 0 };
  let rate = Number(cfg.commissionPercent) || 0;
  const pr = cfg.planRates || {};
  if (plan && pr[plan] != null && pr[plan] !== '') rate = Number(pr[plan]) || 0;
  let base = Number(subtotal) || 0;
  if (cfg.commissionOnDeliveryFee) base += Number(deliveryFee) || 0;
  let amount = money2(base * rate / 100);
  const min = Number(cfg.commissionMinKes) || 0;
  const max = Number(cfg.commissionMaxKes) || 0;
  if (min > 0 && amount < min) amount = min;
  if (max > 0 && amount > max) amount = max;
  if (amount < 0) amount = 0;
  return { rate, amount, base };
}
function money2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// Fields a business owner may never set themselves
const OWNER_LOCKED = ['id', 'ownerId', 'suspended', 'trialEndsAt', 'trialExtended', 'plan', 'planPaidAt', 'planReceipt', 'pendingPlan', 'createdAt', 'planExpiresAt', 'expiryNotified', 'planLocked', 'lockedAt'];
const PUBLIC_PRODUCT_FIELDS = ['id', 'name', 'sub', 'category', 'sourceCat', 'unit', 'packQty', 'packUnit', 'price', 'stock', 'image', 'sku', 'barcode'];
const publicProduct = (p) => { const o = {}; PUBLIC_PRODUCT_FIELDS.forEach((k) => { if (p[k] !== undefined) o[k] = p[k]; }); return o; };
const HEAVY = ['orders', 'customers', 'quotations', 'expenses', 'purchases', 'cart'];

/* ---------- marketplace helpers ---------- */
function slugify(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'item';
}
function productMatchKey(p) {
  const brand = String(p.brand || '').toLowerCase().trim();
  const model = String(p.model || p.sku || '').toLowerCase().trim();
  const name = String(p.name || '').toLowerCase().trim();
  const unit = String(p.unit || p.packUnit || '').toLowerCase();
  const pack = p.packQty ? String(p.packQty) : '';
  const base = [brand, model, name].filter(Boolean).join(' ') || name;
  const norm = base.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  return slugify(norm + (pack ? ' ' + pack : '') + (unit ? ' ' + unit : ''));
}
function marketStatus(b) {
  if (!b || b.suspended || planBlocked(b)) return 'disabled';
  const m = b.marketplace || {};
  if (m.status === 'unavailable') return 'unavailable';
  if (m.status === 'disabled' || m.enabled === false) return 'disabled';
  if (b.onlineStore === false) return 'disabled';
  if (m.enabled === true || b.onlineStore === true || m.status === 'active') return 'active';
  return (b.onlineStore !== false) ? 'active' : 'disabled';
}
function isMarketSeller(b) {
  return marketStatus(b) === 'active' && b.name;
}
function publicStore(b) {
  const m = b.marketplace || {};
  return {
    id: b.id,
    slug: slugify(m.storeSlug || b.name),
    name: m.storeName || b.name,
    description: m.description || b.categoryLabel || '',
    location: m.location || b.address || '',
    phone: m.contactPhone || b.phone || '',
    deliveryAreas: m.deliveryAreas || '',
    pickup: m.pickup !== false,
    deliveryFee: Number(m.deliveryFee || 0),
    paymentMethods: m.paymentMethods || ['mpesa', 'cash'],
    logo: m.logo || b.logoData || '',
    color: b.color || '#0d9488',
    categoryLabel: b.categoryLabel || '',
    rating: Number(m.rating || 0) || null,
    status: marketStatus(b)
  };
}
function listMarketOffers(businesses, q) {
  const qn = String(q || '').toLowerCase().trim();
  const tokens = qn ? qn.split(/[^a-z0-9]+/).filter(Boolean) : [];
  const offers = [];
  businesses.forEach((b) => {
    if (!isMarketSeller(b)) return;
    const store = publicStore(b);
    (b.products || []).forEach((p) => {
      if (p.active === false) return;
      if (p.online === false) return;
      if ((p.stock || 0) <= 0 && p.allowZeroStock !== true) return;
      const hay = [p.name, p.brand, p.model, p.sub, p.category, p.description, p.sku, p.barcode, p.sourceCat]
        .join(' ').toLowerCase();
      if (tokens.length && !tokens.every((t) => hay.includes(t))) return;
      const key = p.marketKey || productMatchKey(p);
      offers.push({
        key,
        product: publicProduct({ ...p, marketKey: key }),
        price: Number(p.price) || 0,
        stock: Number(p.stock) || 0,
        currency: 'KES',
        store
      });
    });
  });
  return offers;
}
function groupOffersByProduct(offers) {
  const map = {};
  offers.forEach((o) => {
    if (!map[o.key]) {
      map[o.key] = {
        key: o.key,
        slug: o.key,
        name: o.product.name,
        brand: o.product.brand || '',
        category: o.product.category || '',
        image: o.product.image || '',
        description: o.product.description || o.product.sub || '',
        offers: []
      };
    }
    map[o.key].offers.push({
      storeId: o.store.id,
      storeSlug: o.store.slug,
      storeName: o.store.name,
      location: o.store.location,
      deliveryFee: o.store.deliveryFee,
      pickup: o.store.pickup,
      price: o.price,
      stock: o.stock,
      productId: o.product.id,
      unit: o.product.unit,
      image: o.product.image || map[o.key].image,
      rating: o.store.rating
    });
    if (!map[o.key].image && o.product.image) map[o.key].image = o.product.image;
  });
  Object.values(map).forEach((g) => {
    g.offers.sort((a, b) => a.price - b.price);
    g.minPrice = g.offers[0] ? g.offers[0].price : 0;
    g.sellerCount = g.offers.length;
  });
  return Object.values(map).sort((a, b) => a.minPrice - b.minPrice);
}
async function loadAllBusinesses() {
  const r = await pool.query(`SELECT id, owner_id, data FROM businesses`);
  return r.rows.map(bizOut);
}
function escapeHtml(t) {
  return String(t || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function marketHtmlPage({ title, description, canonical, body, jsonLd }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}"/>
<link rel="canonical" href="${escapeHtml(canonical)}"/>
<meta property="og:title" content="${escapeHtml(title)}"/>
<meta property="og:description" content="${escapeHtml(description)}"/>
${jsonLd ? `<script type="application/ld+json">${String(jsonLd).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')}</script>` : ''}
<style>
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a}
.wrap{max-width:1100px;margin:0 auto;padding:16px}
header.mh{background:#0f172a;color:#fff;padding:12px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header.mh a{color:#fff;text-decoration:none;font-weight:600}
.search{flex:1;min-width:200px;display:flex;gap:8px}
.search input{flex:1;padding:10px 12px;border-radius:10px;border:0}
.search button{padding:10px 16px;border-radius:10px;border:0;background:#0d9488;color:#fff;font-weight:600;cursor:pointer}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:14px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}
.price{font-weight:700;color:#0d9488;font-size:1.1rem}
.muted{color:#64748b;font-size:.85rem}
.btn{display:inline-block;padding:8px 14px;border-radius:10px;background:#0d9488;color:#fff;text-decoration:none;font-weight:600;font-size:.9rem}
table{width:100%;border-collapse:collapse;font-size:.9rem}
th,td{padding:10px;border-top:1px solid #e2e8f0;text-align:left}
</style>
</head>
<body>
<header class="mh">
  <a href="/marketplace">MyBusinessHub Marketplace</a>
  <form class="search" method="get" action="/search"><input name="q" placeholder="Search products…" /><button type="submit">Search</button></form>
  <a href="/" style="font-size:13px;opacity:.85">Business login</a>
</header>
<div class="wrap">${body}</div>
</body></html>`;
}



/* ---------- helpers ---------- */
const uid = () => crypto.randomBytes(8).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => fmt(new Date());
function addDays(dayStr, n) {
  const p = String(dayStr || today()).slice(0, 10).split('-');
  const d = new Date(+p[0], +p[1] - 1, +p[2]);
  d.setDate(d.getDate() + n);
  return fmt(d);
}
const str = (v, max = 200) => String(v == null ? '' : v).slice(0, max);

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, s, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const calc = await scrypt(pw, Buffer.from(s, 'hex'), 64);
  const exp = Buffer.from(h, 'hex');
  return exp.length === calc.length && crypto.timingSafeEqual(calc, exp);
}
let DUMMY_HASH; // used so unknown emails cost the same time as wrong passwords

/* ---------- rate limiting (in-memory, per instance) ---------- */
const fails = new Map();
const lockedOut = (key, max) => { const e = fails.get(key); return !!e && e.reset > Date.now() && e.n >= max; };
function addFail(key, windowMs) {
  const now = Date.now(); const e = fails.get(key);
  if (!e || e.reset < now) fails.set(key, { n: 1, reset: now + windowMs }); else e.n++;
}
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const e = hits.get(key);
  if (!e || e.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); return false; }
  e.n++;
  return e.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (e.reset < now) hits.delete(k); for (const [k, e] of fails) if (e.reset < now) fails.delete(k); }, 60000).unref();
function clientIp(req) {
  // Hosts append the real client IP last; earlier entries can be spoofed by the client.
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress || '?';
}

/* ---------- http helpers ---------- */
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        const v = JSON.parse(raw);
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function tokenFrom(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/* ---------- data layer ---------- */
async function getCfg(key, def, c = pool) {
  const r = await c.query('SELECT value FROM config WHERE key=$1', [key]);
  return r.rows.length ? r.rows[0].value : def;
}
async function setCfg(key, val, c = pool) {
  await c.query(
    'INSERT INTO config(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',
    [key, JSON.stringify(val)]
  );
}
/* read-modify-write one config value under a row lock, so two requests at the same time can't overwrite each other
   (a lost write used to make a valid recovery code vanish -> "invalid or expired") */
async function updateCfg(key, def, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('INSERT INTO config(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO NOTHING', [key, JSON.stringify(def)]);
    const r = await c.query('SELECT value FROM config WHERE key=$1 FOR UPDATE', [key]);
    const cur = r.rows.length ? r.rows[0].value : def;
    const out = await fn(cur);
    await c.query('UPDATE config SET value=$2::jsonb WHERE key=$1', [key, JSON.stringify(out.value)]);
    await c.query('COMMIT');
    return out.result;
  } catch (e) { try { await c.query('ROLLBACK'); } catch (e2) {} throw e; }
  finally { c.release(); }
}
/* marketplace endpoints: returns { user, isAdmin } or null */
async function requireAuth(req) {
  const u = await authUser(req);
  if (!u) return null;
  return { user: u, isAdmin: isAdmin(u) };
}
async function authUser(req) {
  const t = tokenFrom(req);
  if (!t) return null;
  const r = await pool.query(
    'SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',
    [sha(t)]
  );
  return r.rows[0] || null;
}
const isAdmin = (u) => !!u && u.role === 'admin';
const publicUser = (u) => (u ? { id: u.id, email: u.email, name: u.name || '', role: u.role || 'owner', phone: u.phone || '', created_at: u.created_at || null, createdAt: u.created_at || null } : null);
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions VALUES($1,$2,now()+($3::int * interval '1 day'))", [sha(token), userId, SESSION_DAYS]);
  return token;
}
const KE_TZ = 'Africa/Nairobi';
const bizOut = (r) => ({ ...r.data, id: r.id, ownerId: r.owner_id, timezone: KE_TZ });

function emptyBiz(ownerId, extra) {
  const clean = { ...(extra || {}) };
  ['id', 'ownerId', 'plan', 'suspended', 'trialEndsAt', 'trialExtended', 'planPaidAt', 'planReceipt', 'createdAt', 'planExpiresAt', 'expiryNotified', 'planLocked', 'lockedAt'].forEach((k) => delete clean[k]);
  return {
    id: uid(), ownerId, name: '', phone: '', address: '', payinfo: '', currency: 'KES', categories: [],
    categoryLabel: '', color: '#0d9488', salesPin: '', onlineStore: true, products: [], cart: [], orders: [],
    customers: [], quotations: [], expenses: [], purchases: [], orderN: 0, qtN: 0, purN: 0, onlineN: 0,
    payments: { provider: 'mpesa' },
    ...clean,
    timezone: 'Africa/Nairobi',
    plan: 'FREE', suspended: false, createdAt: today(), trialEndsAt: addDays(today(), 3)
  };
}
// read-modify-write one business under a row lock
async function withBiz(id, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [id]);
    if (!r.rows.length) { await c.query('ROLLBACK'); return { status: 404, body: { error: 'Not found' } }; }
    const out = await fn(bizOut(r.rows[0]), c);
    if (out.save) await c.query('UPDATE businesses SET data=$2::jsonb WHERE id=$1', [id, JSON.stringify(out.save)]);
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

/* ---------- plan expiry ---------- */
const PLAN_DAYS = 30; // nominal month; billing cycle is aligned to the 3rd
const BILLING_DAY = 3; // all paid plans renew / end on the 3rd of the month (Kenya calendar)
const dayDiff = (a, b2) => Math.round((new Date(a + 'T00:00:00+03:00') - new Date(b2 + 'T00:00:00+03:00')) / 86400000);

/** Next billing date on (or after) fromDay — always a calendar 3rd in Kenya time. */
function nextBillingThird(fromDay) {
  const t = String(fromDay || today()).slice(0, 10);
  const p = t.split('-').map(Number);
  let y = p[0], m = p[1], d = p[2];
  if (!y || !m || !d) {
    const n = new Date();
    y = n.getFullYear(); m = n.getMonth() + 1; d = n.getDate();
  }
  // On or before the 3rd → this month's 3rd; after the 3rd → next month's 3rd
  if (d > BILLING_DAY) {
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return y + '-' + String(m).padStart(2, '0') + '-' + String(BILLING_DAY).padStart(2, '0');
}

/** Days remaining until the next 3rd (0 on the 3rd itself). */
function daysUntilBillingThird(fromDay) {
  const t = String(fromDay || today()).slice(0, 10);
  const next = nextBillingThird(t);
  return Math.max(0, dayDiff(next, t));
}

/** Extend plan expiry to the next billing 3rd after the later of today and current expiry. */
function renewToBillingThird(b) {
  const t = today();
  const cur = b.planExpiresAt ? String(b.planExpiresAt).slice(0, 10) : '';
  // If already expires on a future 3rd, move to the 3rd after that; else next 3rd from today
  let base = t;
  if (cur && cur > t) {
    // step one day past current expiry so nextBillingThird advances a full cycle when cur is already a 3rd
    base = addDays(cur, 1);
  }
  let next = nextBillingThird(base);
  // Never end on/before today (e.g. renewing on the 3rd itself): roll on to the following 3rd
  if (next <= t) next = nextBillingThird(addDays(next, 1));
  b.planExpiresAt = next;
  b.billingDay = BILLING_DAY;
  b.planLocked = false; delete b.lockedAt; // renewed by the admin -> account reopens
  return b.planExpiresAt;
}

/** Paid plan that has run out (it is valid until the END of planExpiresAt, Kenya time) */
function planOverdue(b) {
  return !!(b && b.plan && b.plan !== 'FREE' && b.planExpiresAt && String(b.planExpiresAt).slice(0, 10) < today());
}
/** Locked = the job locked it, or its paid plan has already run out. Locked clients only see the Plans screen. */
function planBlocked(b) { return !!(b && (b.planLocked === true || planOverdue(b))); }

function expiryOf(b) { // { kind, date } - the plan runs until the END of that day (Kenya time)
  const paid = b.plan && b.plan !== 'FREE';
  const date = paid ? b.planExpiresAt : b.trialEndsAt;
  return date ? { kind: paid ? 'plan' : 'trial', date: String(date).slice(0, 10) } : null;
}

// Existing paid clients with NO expiry date get the upcoming 3rd. Expired plans are NEVER revived here
// (only the admin can renew a plan, after payment is confirmed).
async function migratePlanExpiry() {
  const rows = (await pool.query("SELECT id FROM businesses WHERE COALESCE(data->>'plan','FREE')<>'FREE' AND COALESCE(data->>'planExpiresAt','')=''")).rows;
  let n = 0;
  for (const r of rows) {
    await withBiz(r.id, async (b) => {
      if (!b.plan || b.plan === 'FREE' || b.planExpiresAt) return { status: 200, body: {} };
      b.planExpiresAt = nextBillingThird(today());
      b.billingDay = BILLING_DAY;
      n++;
      return { save: b, status: 200, body: {} };
    });
  }
  if (n) console.log('[plans] gave', n, 'paid business(es) without an expiry date the upcoming billing 3rd');
}

// Daily: email owners (only if SMTP is set up) when a plan/trial is 7, 3 or 1 day(s) from its end, and once when it has ended.
async function runExpiryReminders() {
  if (!MAIL_ON) return;
  const ids = (await pool.query('SELECT b.id, u.email FROM businesses b JOIN users u ON u.id=b.owner_id')).rows;
  const t = today();
  for (const r of ids) {
    // 1) decide (read only)   2) send   3) record as done only if the email really went out, otherwise retry next run
    const cur = (await pool.query('SELECT data FROM businesses WHERE id=$1', [r.id])).rows[0];
    if (!cur) continue;
    const b0 = cur.data;
    const ex = expiryOf(b0);
    if (!ex || b0.suspended) continue;
    const left = dayDiff(ex.date, t);
    const marks = b0.expiryNotified && b0.expiryNotified.date === ex.date && b0.expiryNotified.kind === ex.kind ? b0.expiryNotified.done || [] : [];
    const step = [1, 3, 7].find((x) => left <= x && left >= 0 && (ex.kind === 'plan' || x === 1));
    const key = left < 0 ? 'ended' : step;
    if (key == null || marks.includes(key) || left < -3) continue;
    const what = ex.kind === 'plan' ? 'subscription' : 'free trial';
    const name = b0.name || 'your business';
    const sent = await sendMail(r.email,
      left < 0 ? `Your ${name} ${what} has ended` : `Your ${name} ${what} ends ${left === 0 ? 'today' : 'in ' + left + ' day' + (left === 1 ? '' : 's')}`,
      `${left < 0 ? `Your ${what} for ${name} ended on ${ex.date}.` : `Your ${what} for ${name} ends on ${ex.date} at 11:59 PM (Kenya time).`}\nOpen MyBusinessHub > Settings > Plans to renew so you don't lose access.`);
    if (!sent) continue;
    await withBiz(r.id, async (b) => {
      const again = expiryOf(b);
      if (!again || again.date !== ex.date) return { status: 200, body: {} }; // renewed meanwhile
      const m = b.expiryNotified && b.expiryNotified.date === ex.date && b.expiryNotified.kind === ex.kind ? b.expiryNotified.done || [] : [];
      b.expiryNotified = { kind: ex.kind, date: ex.date, done: [...m, key] };
      return { save: b, status: 200, body: {} };
    });
  }
}


/** From the 4th (the day after the billing 3rd) every paid plan that has NOT been renewed by the admin is locked.
 *  Nothing is extended automatically any more: only the admin renews a plan, after confirming payment.
 *  Locked clients keep all their data; they only see the Plans screen so they can pay and wait for the admin. */
async function runPlanLock() {
  const rows = (await pool.query("SELECT id FROM businesses WHERE COALESCE(data->>'plan','FREE')<>'FREE' AND COALESCE(data->>'planLocked','false')<>'true' AND COALESCE(data->>'planExpiresAt','')<>'' AND (data->>'planExpiresAt') < $1", [today()])).rows;
  let n = 0;
  for (const r of rows) {
    await withBiz(r.id, async (b) => {
      if (!planOverdue(b) || b.planLocked === true) return { status: 200, body: {} };
      b.planLocked = true;
      b.lockedAt = new Date().toISOString();
      n++;
      return { save: b, status: 200, body: {} };
    });
  }
  if (n) {
    await appendPlatformAudit({ action: 'plan_lock', detail: `Locked ${n} business(es) whose plan was not renewed`, at: new Date().toISOString() });
    console.log('Plan lock: locked', n, 'business(es) with an unrenewed plan');
  }
  return n;
}


/** Backfill owner name/email/phone + createdAt onto every business so admin always sees client details. */
async function enrichBusinessOwnerDetails() {
  const rows = (await pool.query(`
    SELECT b.id, b.created_at AS biz_created, b.owner_id, u.name AS uname, u.email AS uemail, u.phone AS uphone, u.created_at AS user_created
    FROM businesses b
    LEFT JOIN users u ON u.id = b.owner_id
  `)).rows;
  let n = 0;
  for (const r of rows) {
    await withBiz(r.id, async (b) => {
      let changed = false;
      const set = (k, v) => {
        const val = v == null ? '' : String(v).trim();
        if (!val) return;
        if (String(b[k] || '').trim() !== val) { b[k] = val; changed = true; }
      };
      set('ownerName', r.uname);
      set('ownerEmail', r.uemail);
      set('ownerPhone', r.uphone);
      // business phone falls back to owner phone when empty
      if (!(b.phone && String(b.phone).trim()) && r.uphone) { b.phone = String(r.uphone).trim(); changed = true; }
      if (!b.createdAt && r.biz_created) {
        try { b.createdAt = new Date(r.biz_created).toISOString(); changed = true; } catch (e) {}
      }
      if (!b.ownerCreatedAt && r.user_created) {
        try { b.ownerCreatedAt = new Date(r.user_created).toISOString(); changed = true; } catch (e) {}
      }
      // keep a denormalized snapshot for admin lists
      b.client = {
        id: r.owner_id || b.ownerId || '',
        name: b.ownerName || r.uname || '',
        email: b.ownerEmail || r.uemail || '',
        phone: b.ownerPhone || r.uphone || b.phone || '',
        createdAt: b.ownerCreatedAt || (r.user_created ? new Date(r.user_created).toISOString() : null)
      };
      changed = true;
      if (!changed) return { status: 200, body: {} };
      n++;
      return { save: b, status: 200, body: {} };
    });
  }
  if (n) console.log('[admin] enriched client details on', n, 'business(es)');
}

async function init() {

  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  DUMMY_HASH = await hashPassword(crypto.randomBytes(8).toString('hex'));
  if (!(await pool.query('SELECT 1 FROM config WHERE key=$1', ['plans'])).rows.length) await setCfg('plans', DEFAULT_PLANS);
  if (!(await pool.query('SELECT 1 FROM config WHERE key=$1', ['platform'])).rows.length) await setCfg('platform', DEFAULT_PLATFORM);
  // Admin is created from env vars — there is no public "first come first served" admin signup.
  const adminEmail = String(process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  const adminPass = String(process.env.ADMIN_PASSWORD || '');
  const hasAdmin = (await pool.query("SELECT 1 FROM users WHERE role='admin'")).rows.length > 0;
  if (!hasAdmin) {
    if (adminEmail && adminPass.length >= MIN_PASSWORD) {
      await pool.query(
        `INSERT INTO users(id,email,name,role,password_hash) VALUES($1,$2,'Admin','admin',$3)
         ON CONFLICT(email) DO UPDATE SET role='admin', password_hash=EXCLUDED.password_hash`,
        [uid(), adminEmail, await hashPassword(adminPass)]
      );
      const p = await getCfg('platform', DEFAULT_PLATFORM);
      await setCfg('platform', { ...p, email: p.email || adminEmail });
      console.log('Admin account created for', adminEmail, '(you may now remove ADMIN_PASSWORD from the environment)');
    } else {
      console.warn(`No admin exists. Set ADMIN_EMAIL and ADMIN_PASSWORD (min ${MIN_PASSWORD} chars) and restart.`);
    }
  }
  // Recovery: set ADMIN_EMAIL + ADMIN_PASSWORD + ADMIN_RESET=true, redeploy, log in, then remove ADMIN_RESET.
  if (hasAdmin && process.env.ADMIN_RESET === 'true' && adminEmail && adminPass.length >= MIN_PASSWORD) {
    const r = await pool.query("UPDATE users SET email=$1, password_hash=$2 WHERE role='admin'", [adminEmail, await hashPassword(adminPass)]);
    if (r.rowCount) { await pool.query("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role='admin')"); console.log('Admin credentials reset for', adminEmail, '- now remove ADMIN_RESET'); }
  }
  await migratePlanExpiry().catch((e) => console.warn('plan expiry migration', e.message));
  await enrichBusinessOwnerDetails().catch((e) => console.warn('owner details enrich', e.message));
  await pool.query('DELETE FROM sessions WHERE expires_at<now()');
  setInterval(() => pool.query('DELETE FROM sessions WHERE expires_at<now()').catch(() => {}), 3600000).unref();
}

/* ---------- API ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;


/* ---- Per-business M-Pesa Daraja (isolated credentials; never shared across clients) ---- */
function bizPayments(b) {
  const p = (b && b.payments && typeof b.payments === 'object') ? b.payments : {};
  return {
    provider: p.provider || 'mpesa',
    shortcode: String(p.shortcode || p.till || '').trim(),
    till: String(p.till || p.shortcode || '').trim(),
    passkey: String(p.passkey || '').trim(),
    consumerKey: String(p.consumerKey || '').trim(),
    consumerSecret: String(p.consumerSecret || '').trim(),
    transactionType: p.transactionType === 'CustomerBuyGoodsOnline' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    sandbox: p.sandbox !== false,
    callbackUrl: String(p.callbackUrl || '').trim(),
    account: String(p.account || '').trim(),
    proxyUrl: String(p.proxyUrl || '').trim()
  };
}
function darajaConfigured(p) {
  return !!(p.consumerKey && p.consumerSecret && p.passkey && (p.shortcode || p.till));
}
function darajaTs() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}
function normalizeMsisdnKe(phone) {
  let s = String(phone || '').replace(/\D/g, '');
  if (s.startsWith('0')) s = '254' + s.slice(1);
  if (s.startsWith('7') || s.startsWith('1')) s = '254' + s;
  if (!s.startsWith('254')) s = '254' + s;
  return s.slice(0, 12);
}
async function darajaToken(p) {
  const base = p.sandbox ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';
  const auth = Buffer.from(p.consumerKey + ':' + p.consumerSecret).toString('base64');
  const res = await fetch(base + '/oauth/v1/generate?grant_type=client_credentials', {
    headers: { Authorization: 'Basic ' + auth }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.errorMessage || data.error_description || 'Daraja token failed');
  return data.access_token;
}
async function darajaStkForBusiness(b, { phone, amount, accountRef, description, publicBase }) {
  const p = bizPayments(b);
  if (!darajaConfigured(p)) {
    return { ok: true, via: 'demo', demo: true, message: 'Daraja keys not set for this business only — confirm with M-Pesa SMS code' };
  }
  const shortcode = p.shortcode || p.till;
  if (!/^\d{4,10}$/.test(shortcode)) throw new Error('Shortcode in Settings must be the numeric Till / Paybill (sandbox: 174379), currently "' + shortcode.slice(0, 30) + '"');
  if (!p.callbackUrl && !/^https:\/\//.test(process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '')) throw new Error('Safaricom needs a public HTTPS callback URL. Set it in Settings or set PUBLIC_BASE_URL on the server.');
  const token = await darajaToken(p);
  const ts = darajaTs();
  const password = Buffer.from(shortcode + p.passkey + ts).toString('base64');
  const base = p.sandbox ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';
  // Callback is always business-scoped so payments cannot land on another client
  const cb = p.callbackUrl || (publicBase ? (publicBase.replace(/\/$/, '') + '/api/mpesa/callback/' + encodeURIComponent(b.id)) : '');
  if (!cb) throw new Error('Set callback URL for this business (or PUBLIC_BASE_URL on server)');
  const body = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: ts,
    TransactionType: (p.sandbox && shortcode === '174379') ? 'CustomerPayBillOnline' : p.transactionType, // the sandbox test shortcode only accepts Paybill
    Amount: Math.max(1, Math.round(Number(amount) || 1)),
    PartyA: normalizeMsisdnKe(phone),
    PartyB: shortcode,
    PhoneNumber: normalizeMsisdnKe(phone),
    CallBackURL: cb,
    AccountReference: String(accountRef || p.account || ('B' + String(b.id).slice(0, 8))).slice(0, 12),
    TransactionDesc: String(description || (b.name || 'Sale')).slice(0, 13)
  };
  const res = await fetch(base + '/mpesa/stkpush/v1/processrequest', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ResponseCode === '1' || data.errorCode) {
    throw new Error(data.errorMessage || data.ResponseDescription || 'STK push failed for this business');
  }
  return { ok: true, via: 'daraja', businessId: b.id, data };
}

async function handleApi(req, res, pathname) {
  const method = req.method;
  const reqUrl = new URL(req.url || '/', 'http://localhost');
  const qparams = reqUrl.searchParams;
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  }
  if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const ip = clientIp(req);
  if (limited('api:' + ip, 300, 60000)) return json(res, 429, { error: 'Too many requests, slow down' });

  if (pathname === '/api/health' && method === 'GET') {
    await pool.query('SELECT 1');
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/register' && method === 'POST') {
    if (limited('reg:' + ip, 10, 3600000)) return json(res, 429, { error: 'Too many sign-ups from this network' });
    const body = await readBody(req);
    const email = str(body.email, 254).toLowerCase().trim();
    const password = String(body.password || '');
    if (!EMAIL_RE.test(email) || password.length < MIN_PASSWORD || password.length > 200) {
      return json(res, 400, { error: `Valid email and password (min ${MIN_PASSWORD}) required` });
    }
    const id = uid();
    try {
      await pool.query(
        "INSERT INTO users(id,email,name,phone,role,password_hash) VALUES($1,$2,$3,$4,'owner',$5)",
        [id, email, str(body.name), str(body.phone, 40), await hashPassword(password)]
      );
    } catch (e) {
      if (e.code === '23505') return json(res, 409, { error: 'Email already registered' });
      throw e;
    }
    const user = (await pool.query('SELECT * FROM users WHERE id=$1', [id])).rows[0];
    await appendPlatformAudit({
      action: 'owner_registered',
      detail: `New owner: ${str(body.name) || '—'} · ${email} · ${str(body.phone, 40) || '—'}`,
      at: new Date().toISOString(),
      meta: { userId: id, name: str(body.name), email, phone: str(body.phone, 40), createdAt: new Date().toISOString() }
    });
    return json(res, 201, { token: await newSession(id), user: publicUser(user) });
  }

  if (pathname === '/api/admin/register' && method === 'POST') {
    return json(res, 403, { error: 'Admin signup is disabled. Set ADMIN_EMAIL and ADMIN_PASSWORD on the server, then log in.' });
  }

  if (pathname === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    const email = str(body.email, 254).toLowerCase().trim();
    const password = String(body.password || '').slice(0, 200);
    // only FAILED attempts count; a victim's account can't be locked from other networks
    if (lockedOut('login-ip:' + ip, 30) || lockedOut('login-em:' + email + '|' + ip, 8)) {
      return json(res, 429, { error: 'Too many failed login attempts. Try again in 15 minutes.' });
    }
    const user = (await pool.query('SELECT * FROM users WHERE email=$1', [email])).rows[0];
    const ok = await verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) {
      addFail('login-ip:' + ip, 900000); addFail('login-em:' + email + '|' + ip, 900000);
      return json(res, 401, { error: 'Invalid email or password' });
    }
    fails.delete('login-em:' + email + '|' + ip);
    if (body.adminOnly && !isAdmin(user)) return json(res, 403, { error: 'Not a platform admin account' });
    if (!body.adminOnly && isAdmin(user) && body.clientOnly) return json(res, 403, { error: 'Use admin login for this account' });
    return json(res, 200, { token: await newSession(user.id), user: publicUser(user), isAdmin: isAdmin(user) });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    const t = tokenFrom(req);
    if (t) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [sha(t)]);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/version' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return json(res, 200, { version: APP_VERSION, build: swVersion(path.join(__dirname, 'public')) });
  }

  if (pathname === '/api/me' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    return json(res, 200, {
      user: publicUser(u), isAdmin: isAdmin(u),
      plans: mergePlans(await getCfg('plans', DEFAULT_PLANS)), platformUpdate: await getCfg('platformUpdate', null)
    });
  }

  if (pathname === '/api/me' && method === 'PATCH') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const name = body.name != null ? str(body.name, 120) : u.name;
    const phone = body.phone != null ? str(body.phone, 40) : (u.phone || '');
    const wantsEmail = body.email != null && str(body.email, 254).toLowerCase().trim() !== String(u.email).toLowerCase();
    const newPw = body.newPassword != null && body.newPassword !== '' ? String(body.newPassword) : '';
    let email = u.email;
    if (wantsEmail || newPw) {
      // Sign-in details need the current password, so a stolen open session cannot take over the account.
      if (limited('acctchg:' + u.id, 10, 3600000)) return json(res, 429, { error: 'Too many attempts. Try again later.' });
      if (!(await verifyPassword(String(body.currentPassword || ''), u.password_hash))) return json(res, 403, { error: 'Current password is incorrect' });
    }
    if (wantsEmail) {
      email = str(body.email, 254).toLowerCase().trim();
      if (!EMAIL_RE.test(email)) return json(res, 400, { error: 'Enter a valid email address' });
      const dup = (await pool.query('SELECT id FROM users WHERE email=$1 AND id<>$2', [email, u.id])).rows[0];
      if (dup) return json(res, 409, { error: 'That email is already used by another account' });
    }
    if (newPw && newPw.length < MIN_PASSWORD) return json(res, 400, { error: 'New password must be at least ' + MIN_PASSWORD + ' characters' });
    await pool.query('UPDATE users SET name=$1, phone=$2, email=$3 WHERE id=$4', [name, phone, email, u.id]);
    if (newPw) {
      await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await hashPassword(newPw), u.id]);
      const t = tokenFrom(req);
      await pool.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [u.id, t ? sha(t) : '']); // sign out other devices
    }
    const row = (await pool.query('SELECT * FROM users WHERE id=$1', [u.id])).rows[0];
    return json(res, 200, { user: publicUser(row) });
  }

  // Upload a local-only account to the server (same as register, used during sync)
  if (pathname === '/api/accounts/sync' && method === 'POST') {
    if (limited('accsync:' + ip, 30, 3600000)) return json(res, 429, { error: 'Too many account syncs' });
    const body = await readBody(req);
    const email = str(body.email, 254).toLowerCase().trim();
    const password = String(body.password || '');
    const name = str(body.name || '', 120);
    if (!EMAIL_RE.test(email) || password.length < MIN_PASSWORD) {
      return json(res, 400, { error: 'Valid email and password required to sync account' });
    }
    const existing = (await pool.query('SELECT * FROM users WHERE email=$1', [email])).rows[0];
    if (existing) {
      const ok = await verifyPassword(password, existing.password_hash);
      if (!ok) return json(res, 401, { error: 'Account exists with a different password' });
      return json(res, 200, { token: await newSession(existing.id), user: publicUser(existing), existed: true });
    }
    const id = uid();
    const hash = await hashPassword(password);
    await pool.query(
      'INSERT INTO users (id, email, password_hash, name, role) VALUES ($1,$2,$3,$4,$5)',
      [id, email, hash, name || email.split('@')[0], 'owner']
    );
    const row = (await pool.query('SELECT * FROM users WHERE id=$1', [id])).rows[0];
    await appendPlatformAudit({
      action: 'account_synced',
      detail: 'Local account uploaded: ' + email,
      user: email,
      clientEmail: email,
      source: 'sync'
    }).catch(() => {});
    return json(res, 201, { token: await newSession(id), user: publicUser(row), existed: false });
  }

  if (pathname === '/api/notices' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    return json(res, 200, { notices: await getCfg('notices', []), platformUpdate: await getCfg('platformUpdate', null) });
  }

  if (pathname === '/api/businesses' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const r = isAdmin(u)
      ? await pool.query('SELECT * FROM businesses ORDER BY created_at')
      : await pool.query('SELECT * FROM businesses WHERE owner_id=$1 ORDER BY created_at', [u.id]);
    return json(res, 200, { businesses: r.rows.map(bizOut) });
  }

  if (pathname === '/api/businesses' && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    if (isAdmin(u)) return json(res, 403, { error: 'Admin cannot create client businesses here' });
    const body = await readBody(req);
    const mine = (await pool.query('SELECT data FROM businesses WHERE owner_id=$1 ORDER BY created_at', [u.id])).rows;
    const plans = mergePlans(await getCfg('plans', DEFAULT_PLANS));
    const planKey = mine[0]?.data?.plan || 'FREE';
    const limit = (plans[planKey] || DEFAULT_PLANS.FREE).bizLimit || 1;
    if (mine.length >= limit) return json(res, 403, { error: 'Plan business limit reached' });
    const b = emptyBiz(u.id, body);
    // keep the id the device already uses, so later syncs (PUT by id) find this business instead of making copies
    if (typeof body.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(body.id)) {
      const taken = (await pool.query('SELECT 1 FROM businesses WHERE id=$1', [body.id])).rowCount;
      if (!taken) b.id = body.id;
    }
    await pool.query('INSERT INTO businesses(id,owner_id,data) VALUES($1,$2,$3::jsonb)', [b.id, u.id, JSON.stringify(b)]);
    return json(res, 201, { business: b });
  }

  const bizMatch = pathname.match(/^\/api\/businesses\/([^/]+)$/);
  if (bizMatch) {
    const id = bizMatch[1];
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [id])).rows[0];
    if (!row) return json(res, 404, { error: 'Not found' });
    if (!isAdmin(u) && row.owner_id !== u.id) return json(res, 403, { error: 'Forbidden' });

    if (method === 'GET') return json(res, 200, { business: bizOut(row) });

    if (method === 'PUT' || method === 'PATCH') {
      const body = await readBody(req);
      const out = await withBiz(id, async (b, c) => {
        let nb;
        if (!isAdmin(u)) {
          const restore = body._restore === true; // owner restoring a backup file: the backup wins
          nb = { ...b, ...body };
          delete nb._restore;
          OWNER_LOCKED.forEach((k) => { nb[k] = b[k]; }); // server keeps control of these
          nb.timezone = KE_TZ;
          nb.auditLogs = mergeAuditLogs(b.auditLogs, body.auditLogs); // offline + multi-device entries are unioned, never overwritten
          { // deleted products stay deleted, even if a stale device pushes them again
            const m = {};
            [...(Array.isArray(b.deletedProducts) ? b.deletedProducts : []), ...(Array.isArray(body.deletedProducts) ? body.deletedProducts : [])]
              .forEach((t) => { if (t && t.id) m[t.id] = t; });
            if (restore && Array.isArray(body.products)) body.products.forEach((p) => { if (p && p.id) delete m[p.id]; });
            nb.deletedProducts = Object.values(m).slice(-5000);
            if (Array.isArray(nb.products) && nb.deletedProducts.length) {
              const gone = new Set(nb.deletedProducts.map((t) => t.id));
              nb.products = nb.products.filter((p) => !(p && gone.has(p.id)));
            }
          }
          if (Array.isArray(body.workers)) { // plan worker limit: existing workers stay, extra new ones are dropped
            const plans = mergePlans(await getCfg('plans', DEFAULT_PLANS, c));
            const pl = plans[b.plan || 'FREE'] || plans.FREE || {};
            const lim = typeof pl.workers === 'number' ? pl.workers : Infinity;
            const have = new Set((b.workers || []).map((w) => w && w.id));
            const keep = body.workers.filter((w) => w && have.has(w.id));
            const added = body.workers.filter((w) => w && !have.has(w.id));
            nb.workers = [...keep, ...added.slice(0, Math.max(0, lim - keep.length))];
          }
          // ---- Algorithm 4 COTM: conflict-aware offline transaction merge ----
          if (!restore && (Array.isArray(body.orders) || Array.isArray(b.orders))) {
            const beforeKeys = new Set((b.orders || []).map((o) => cotmOrderKey(cotmNormalizeOrder(o))).filter(Boolean));
            const merged = mergeOrdersCotm(b.orders || [], body.orders || [], { businessId: id });
            nb.orders = merged.orders;
            // New orders = present after merge but not on server before this request
            const newOrders = merged.orders.filter((o) => {
              const k = cotmOrderKey(o);
              return k && !beforeKeys.has(k);
            });
            const nowIso = new Date().toISOString();
            const stockConflicts = [];
            // Prefer server product stock as baseline, then apply only NEW order deductions
            // so a stale device cannot inflate stock and erase sales made elsewhere.
            if (Array.isArray(b.products)) {
              const base = b.products.map((p) => ({ ...p }));
              // Allow incoming to update non-stock product fields (name, price) by id
              if (Array.isArray(body.products)) {
                const byId = new Map(base.map((p) => [p.id, p]));
                body.products.forEach((ip) => {
                  if (!ip || !ip.id) return;
                  const cur = byId.get(ip.id);
                  if (cur) {
                    ['name', 'price', 'cost', 'sku', 'barcode', 'unit', 'packQty', 'packUnit', 'subQty', 'subUnit', 'priceSub', 'priceContent', 'category', 'sub', 'image', 'reorder', 'batch', 'expiry', 'active'].forEach((f) => {
                      if (ip[f] !== undefined) cur[f] = ip[f];
                    });
                  } else {
                    base.push({ ...ip });
                    byId.set(ip.id, base[base.length - 1]);
                  }
                });
              }
              nb.products = applyNewOrderStock(base, newOrders, stockConflicts, nowIso);
              // Manual stock changes (restock, purchases, counts, refunds) arrive as small signed adjustments with unique ids.
              // Each id is applied exactly once, in any order, from any device - so retries and offline batches never double count or get lost.
              {
                const seen = new Set(Array.isArray(b.stockAdjSeen) ? b.stockAdjSeen : []);
                const pById = new Map(nb.products.map((p) => [p.id, p]));
                const oldKeys = beforeKeys;
                const newByKey = new Map(newOrders.map((o) => [cotmOrderKey(o), o]));
                (Array.isArray(body.stockAdj) ? body.stockAdj : []).forEach((a) => {
                  if (!a || !a.id || seen.has(a.id)) return;
                  const p = pById.get(a.pid);
                  const d = Number(a.d);
                  if (!p || !isFinite(d) || d === 0) return;
                  // restore for an order the server never deducted (new + already cancelled) would inflate stock
                  if (a.cx) {
                    const no = newByKey.get('id:' + String(a.cx));
                    if (no && String(no.status || '').toUpperCase() === 'CANCELLED' && !oldKeys.has('id:' + String(a.cx))) { seen.add(a.id); return; }
                  }
                  p.stock = Math.max(0, Math.round(((Number(p.stock) || 0) + d) * 1000000) / 1000000);
                  seen.add(a.id);
                });
                nb.stockAdjSeen = Array.from(seen).slice(-6000);
                delete nb.stockAdj;
              }
            }
            const allConflicts = mergeCotmConflicts(b.cotmConflicts, [...(merged.conflicts || []), ...stockConflicts], body.cotmConflicts);
            nb.cotmConflicts = allConflicts;
            nb.cotmLastMerge = {
              at: nowIso,
              added: newOrders.length,
              conflictsOpen: allConflicts.filter((c) => c.status === 'open').length,
              deviceId: body.deviceId || null
            };
            ['orderN', 'onlineN'].forEach((k) => {
              nb[k] = Math.max(Number(body[k]) || 0, Number(b[k]) || 0, Number(nb[k]) || 0);
            });
            // device sequence watermarks (per-device max)
            const seqIn = body.cotmDeviceSeq || {};
            const seqHad = b.cotmDeviceSeq || {};
            const seqOut = { ...seqHad };
            Object.keys(seqIn).forEach((d) => {
              seqOut[d] = Math.max(Number(seqHad[d]) || 0, Number(seqIn[d]) || 0);
            });
            if (body.deviceId && body.deviceSeq != null) {
              const d = String(body.deviceId);
              seqOut[d] = Math.max(Number(seqOut[d]) || 0, Number(body.deviceSeq) || 0);
            }
            nb.cotmDeviceSeq = seqOut;
          } else if (restore && Array.isArray(body.orders)) {
            // explicit backup restore: still normalize + keep auditability
            const merged = mergeOrdersCotm([], body.orders, { restore: true });
            nb.orders = merged.orders;
          }
        } else {
          nb = { ...b };
          ['plan', 'suspended', 'trialEndsAt', 'trialExtended', 'name', 'salesPin', 'pinLocked', 'pinFails', 'pinLockedAt'].forEach((k) => { if (body[k] !== undefined) nb[k] = body[k]; });
          if (body.rejectPendingPlan) nb.pendingPlan = null;
          if (typeof body.planExpiresAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.planExpiresAt)) nb.planExpiresAt = body.planExpiresAt;
          if (nb.planExpiresAt && String(nb.planExpiresAt).slice(0, 10) >= today()) { nb.planLocked = false; delete nb.lockedAt; }
          if (body.plan && body.plan !== 'FREE') {
            // new plan / confirmed payment → align expiry to the billing 3rd (remaining days = days until that 3rd)
            if (!(typeof body.planExpiresAt === 'string') && (b.plan !== body.plan || b.pendingPlan || !b.planExpiresAt)) {
              nb.planExpiresAt = b.planExpiresAt;
              renewToBillingThird(nb);
            }
            nb.planPaidAt = today();
            nb.billingDay = BILLING_DAY;
            nb.planReceipt = (b.pendingPlan && b.pendingPlan.receipt) || b.planReceipt || 'ADMIN-' + Date.now();
            nb.pendingPlan = null;
          }
        }
        nb.id = id; nb.ownerId = row.owner_id;
        return { save: nb, status: 200, body: { business: nb } };
      });
      return json(res, out.status, out.body);
    }

    if (method === 'DELETE') {
      await pool.query('DELETE FROM businesses WHERE id=$1', [id]);
      return json(res, 200, { ok: true });
    }
  }

  const planReq = pathname.match(/^\/api\/businesses\/([^/]+)\/plan-request$/);
  if (planReq && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const plans = mergePlans(await getCfg('plans', DEFAULT_PLANS));
    const plan = String(body.plan || '');
    if (!plans[plan] || plan === 'FREE') return json(res, 400, { error: 'Unknown plan' });
    const out = await withBiz(planReq[1], async (b, c) => {
      if (!isAdmin(u) && b.ownerId !== u.id) return { status: 403, body: { error: 'Forbidden' } };
      b.pendingPlan = { plan, receipt: str(body.receipt, 60), phone: str(body.phone, 40), at: new Date().toISOString() };
      const alerts = await getCfg('adminAlerts', [], c);
      alerts.push({ id: uid(), type: 'plan_payment', businessId: b.id, businessName: b.name || '', ownerId: b.ownerId, at: b.pendingPlan.at,
        message: `Plan payment claimed: ${b.name || b.id} → ${plan}, receipt ${b.pendingPlan.receipt || 'n/a'}. Verify, then set the plan in Admin.` });
      await setCfg('adminAlerts', alerts.slice(-100), c);
      if (MAIL_ON) {
        pool.query("SELECT email FROM users WHERE role='admin' ORDER BY created_at LIMIT 1").then((r) => {
          const to = process.env.ADMIN_NOTIFY_EMAIL || (r.rows[0] && r.rows[0].email);
          if (to) sendMail(to, 'Plan payment to confirm: ' + (b.name || b.id), `${b.name || b.id} says they paid for the ${plan} plan.\nM-Pesa receipt: ${b.pendingPlan.receipt || 'n/a'}\nPhone: ${b.pendingPlan.phone || 'n/a'}\n\nCheck your till, then confirm in Admin > Dashboard.`).catch(() => {});
        }).catch(() => {});
      }
      return { save: b, status: 200, body: { ok: true, pendingPlan: b.pendingPlan } };
    });
    return json(res, out.status, out.body);
  }


  // Per-business STK: uses ONLY that business's Daraja keys (no platform / cross-client keys)
  const stkMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/mpesa\/stk$/);
  if (stkMatch && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const id = stkMatch[1];
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [id])).rows[0];
    if (!row) return json(res, 404, { error: 'Business not found' });
    if (!isAdmin(u) && row.owner_id !== u.id) return json(res, 403, { error: 'Forbidden — not your business' });
    const b = bizOut(row);
    const body = await readBody(req);
    const phone = str(body.phone, 40);
    const amount = Number(body.amount) || 0;
    if (!phone || amount < 1) return json(res, 400, { error: 'phone and amount required' });
    const publicBase = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '';
    try {
      const result = await darajaStkForBusiness(b, {
        phone, amount,
        accountRef: str(body.accountRef || body.orderRef, 12) || undefined,
        description: str(body.description, 13) || undefined,
        publicBase
      });
      await withBiz(id, async (biz) => {
        if (!biz.mpesaPending) biz.mpesaPending = [];
        biz.mpesaPending.unshift({
          id: uid(),
          at: new Date().toISOString(),
          phone: normalizeMsisdnKe(phone),
          amount: Math.round(amount),
          checkoutRequestId: (result.data && (result.data.CheckoutRequestID || result.data.CheckoutRequestId)) || null,
          merchantRequestId: (result.data && result.data.MerchantRequestID) || null,
          via: result.via,
          businessId: id
        });
        biz.mpesaPending = biz.mpesaPending.slice(0, 100);
        return { save: biz, status: 200, body: {} };
      });
      return json(res, 200, result);
    } catch (e) {
      return json(res, 400, { error: e.message || 'STK failed' });
    }
  }

  // Safaricom callback — scoped by business id (payments never shared across clients)
  const cbMatch = pathname.match(/^\/api\/mpesa\/callback\/([^/]+)$/);
  if (cbMatch && method === 'POST') {
    const id = cbMatch[1];
    const body = await readBody(req);
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [id])).rows[0];
    if (!row) return json(res, 404, { error: 'Unknown business' });
    try {
      await withBiz(id, async (biz) => {
        if (!biz.mpesaCallbacks) biz.mpesaCallbacks = [];
        const stk = body.Body && body.Body.stkCallback ? body.Body.stkCallback : body;
        const meta = {};
        ((stk.CallbackMetadata && stk.CallbackMetadata.Item) || []).forEach((it) => {
          if (it && it.Name) meta[it.Name] = it.Value;
        });
        biz.mpesaCallbacks.unshift({
          id: uid(),
          at: new Date().toISOString(),
          businessId: id,
          resultCode: stk.ResultCode,
          resultDesc: stk.ResultDesc,
          checkoutRequestId: stk.CheckoutRequestID || stk.CheckoutRequestId,
          merchantRequestId: stk.MerchantRequestID,
          amount: meta.Amount,
          mpesaReceiptNumber: meta.MpesaReceiptNumber,
          phone: meta.PhoneNumber
        });
        biz.mpesaCallbacks = biz.mpesaCallbacks.slice(0, 200);
        if (meta.MpesaReceiptNumber) {
          if (!biz.usedMpesaCodes) biz.usedMpesaCodes = [];
          const code = String(meta.MpesaReceiptNumber).toUpperCase();
          if (!biz.usedMpesaCodes.some((x) => String(x.code || x).toUpperCase() === code)) {
            biz.usedMpesaCodes.unshift({ code, at: new Date().toISOString(), source: 'callback', businessId: id });
            biz.usedMpesaCodes = biz.usedMpesaCodes.slice(0, 500);
          }
        }
        return { save: biz, status: 200, body: {} };
      });
    } catch (e) {
      console.warn('mpesa callback', id, e.message);
    }
    return json(res, 200, { ResultCode: 0, ResultDesc: 'Accepted' });
  }

  if (pathname === '/api/admin/overview' && method === 'GET') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const clients = (await pool.query("SELECT * FROM users WHERE role<>'admin' ORDER BY created_at DESC")).rows;
    const bizs = (await pool.query(
      `SELECT b.id, b.owner_id, b.created_at AS biz_created,
              b.data->>'name' AS name,
              b.data->>'plan' AS plan,
              b.data->>'suspended' AS suspended,
              b.data->>'planLocked' AS "planLocked",
              b.data->>'planExpiresAt' AS "planExpiresAt",
              b.data->>'createdAt' AS "createdAt",
              b.data->>'trialEndsAt' AS "trialEndsAt",
              b.data->'onlineStore' AS "onlineStore",
              b.data->>'phone' AS phone,
              b.data->>'address' AS address,
              b.data->>'city' AS city,
              b.data->>'ownerName' AS "ownerName",
              b.data->>'ownerEmail' AS "ownerEmail",
              b.data->>'ownerPhone' AS "ownerPhone",
              u.name AS uname, u.email AS uemail, u.phone AS uphone, u.created_at AS user_created
       FROM businesses b
       LEFT JOIN users u ON u.id = b.owner_id
       ORDER BY b.created_at DESC`
    )).rows;
    const planCounts = {};
    bizs.forEach((b) => { const k = b.plan || 'FREE'; planCounts[k] = (planCounts[k] || 0) + 1; });
    return json(res, 200, {
      clients: clients.map(publicUser),
      businesses: bizs.map((b) => {
        // the account row is the source of truth (the client edits it in Settings); old copies inside the business only fill gaps
        const ownerName = b.uname || b.ownerName || '';
        const ownerEmail = b.uemail || b.ownerEmail || '';
        const ownerPhone = b.uphone || b.ownerPhone || b.phone || '';
        const createdAt = b.createdAt || (b.biz_created ? new Date(b.biz_created).toISOString() : null);
        return {
          id: b.id,
          name: b.name || 'Unnamed',
          ownerId: b.owner_id,
          plan: b.plan || 'FREE',
          suspended: b.suspended === true || b.suspended === 'true',
          planLocked: b.planLocked === true || b.planLocked === 'true',
          planExpiresAt: b.planExpiresAt || null,
          createdAt,
          trialEndsAt: b.trialEndsAt,
          onlineStore: b.onlineStore !== false && b.onlineStore !== 'false',
          phone: b.phone || ownerPhone || '',
          address: b.address || '',
          city: b.city || '',
          ownerName,
          ownerEmail,
          ownerPhone,
          ownerCreatedAt: b.user_created ? new Date(b.user_created).toISOString() : null,
          client: { name: ownerName, email: ownerEmail, phone: ownerPhone, createdAt: b.user_created ? new Date(b.user_created).toISOString() : null }
        };
      }),
      planCounts, plans: mergePlans(await getCfg('plans', DEFAULT_PLANS)), platform: await getCfg('platform', DEFAULT_PLATFORM),
      notices: await getCfg('notices', []),
      totals: { clients: clients.length, businesses: bizs.length, suspended: bizs.filter((b) => b.suspended === true || b.suspended === 'true').length }
    });
  }

  if (pathname === '/api/admin/enrich-clients' && method === 'POST') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    await enrichBusinessOwnerDetails();
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/users/reset-password' && method === 'POST') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const password = String(body.password || '');
    if (password.length < MIN_PASSWORD || password.length > 200) return json(res, 400, { error: `New password required (min ${MIN_PASSWORD})` });
    const r = await pool.query("UPDATE users SET password_hash=$2 WHERE id=$1 AND role<>'admin'", [String(body.userId), await hashPassword(password)]);
    if (!r.rowCount) return json(res, 404, { error: 'User not found' });
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [String(body.userId)]);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/users' && method === 'DELETE') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const uidDel = String(body.userId || '');
    if (!uidDel) return json(res, 400, { error: 'userId required' });
    const target = (await pool.query('SELECT id, role FROM users WHERE id=$1', [uidDel])).rows[0];
    if (!target) return json(res, 404, { error: 'User not found' });
    if (target.role === 'admin') return json(res, 403, { error: 'Cannot delete admin' });
    // Remove businesses first, then sessions, then user
    await pool.query('DELETE FROM businesses WHERE owner_id=$1', [uidDel]);
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [uidDel]);
    await pool.query("DELETE FROM users WHERE id=$1 AND role<>'admin'", [uidDel]);
    return json(res, 200, { ok: true, deleted: uidDel });
  }


  if (pathname === '/api/auth/forgot' && method === 'POST') {
    if (limited('forgot:' + ip, 8, 3600000)) return json(res, 429, { error: 'Too many requests, try again later' });
    const body = await readBody(req);
    const email = String(body.email || '').toLowerCase().trim();
    if (!email) return json(res, 400, { error: 'Email required' });
    const requestId = crypto.randomBytes(16).toString('hex'); // lets ONLY this browser receive the code once approved
    const generic = MAIL_ON
      ? { ok: true, emailed: true, requestId, message: 'If that email has an account, a 6-digit recovery code has been sent to it (valid 30 min). Check your spam folder too.' }
      : { ok: true, waiting: true, requestId, message: 'Request sent to the platform admin. As soon as they approve it, your recovery code appears on this page automatically (valid 30 min). Keep this page open.' };
    const u = (await pool.query('SELECT id, email, name, role FROM users WHERE email=$1 AND role<>\'admin\'', [email])).rows[0];
    if (!u) return json(res, 200, generic);
    const code = await updateCfg('resetTokens', {}, async (tokens) => {
      Object.keys(tokens).forEach((k) => { if (!tokens[k] || tokens[k].expires < Date.now()) delete tokens[k]; });
      let t = tokens[email];
      if (t && t.userId === u.id && t.plain) {
        // a code is already active: keep it (a second click must NOT replace the code the admin approved / was emailed)
        t.reqs = [...(t.reqs || []), sha(requestId)].slice(-10);
        return { value: tokens, result: t.plain };
      }
      const nc = String(crypto.randomInt(100000, 1000000));
      tokens[email] = { codeHash: sha(nc), plain: nc, userId: u.id, expires: Date.now() + 30 * 60 * 1000, tries: 0, approved: false, reqs: [sha(requestId)] };
      return { value: tokens, result: nc };
    });
    await updateCfg('adminAlerts', [], async (alerts) => {
      alerts = alerts.filter((x) => !(x.type === 'password_reset_request' && x.email === email));
      alerts.push({ id: uid(), type: 'password_reset_request', email, userId: u.id, name: u.name || '', at: new Date().toISOString(), message: 'Password recovery requested by ' + email + '. Press Approve to send the code straight to their recovery page (valid 30 min). Only approve if you trust the request.' });
      return { value: alerts.slice(-100) };
    });
    if (MAIL_ON) sendMail(email, 'Your BusinessHub recovery code', 'Your BusinessHub password recovery code is ' + code + '.\nIt is valid for 30 minutes. If you did not ask for this, ignore this email.').catch(() => {});
    return json(res, 200, generic);
  }

  // The recovery page asks this every few seconds; the code is released only to the browser that made the request, and only after approval
  if (pathname === '/api/auth/forgot/status' && method === 'POST') {
    if (limited('fstat:' + ip, 400, 3600000)) return json(res, 429, { error: 'Too many requests' });
    const body = await readBody(req);
    const email = String(body.email || '').toLowerCase().trim();
    const requestId = String(body.requestId || '');
    const tokens = await getCfg('resetTokens', {});
    const t = tokens[email];
    if (t && Date.now() < (t.expires || 0) && t.approved && t.plain && requestId && (t.reqs || []).includes(sha(requestId))) {
      return json(res, 200, { ready: true, code: t.plain, expiresAt: t.expires });
    }
    return json(res, 200, { ready: false });
  }

  if (pathname === '/api/admin/recovery/approve' && method === 'POST') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const email = String(body.email || '').toLowerCase().trim();
    const okApprove = await updateCfg('resetTokens', {}, async (tokens) => {
      const t = tokens[email];
      if (!t || Date.now() > (t.expires || 0)) return { value: tokens, result: false };
      t.approved = true;
      return { value: tokens, result: true };
    });
    if (!okApprove) return json(res, 404, { error: 'That request has expired. Ask the client to request a new code.' });
    await updateCfg('adminAlerts', [], async (alerts) => ({ value: alerts.filter((x) => !(x.type === 'password_reset_request' && x.email === email)) }));
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/reset' && method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').toLowerCase().trim();
    const code = String(body.code || '').trim();
    const password = String(body.password || '');
    if (limited('reset:' + ip, 10, 900000)) return json(res, 429, { error: 'Too many attempts, try again later' });
    if (!email || !code || password.length < MIN_PASSWORD || password.length > 200) return json(res, 400, { error: `Email, recovery code and new password (min ${MIN_PASSWORD} characters) required` });
    const res2 = await updateCfg('resetTokens', {}, async (tokens) => {
      const t = tokens[email];
      if (!t) return { value: tokens, result: { err: 'No active recovery request for this email. Press "Get recovery code" again to get a new code.' } };
      if (Date.now() > (t.expires || 0)) { delete tokens[email]; return { value: tokens, result: { err: 'This recovery code has expired (codes last 30 minutes). Request a new one.' } }; }
      if (t.codeHash !== sha(code)) {
        t.tries = (t.tries || 0) + 1;
        const left = 5 - t.tries;
        if (left <= 0) { delete tokens[email]; return { value: tokens, result: { err: 'Too many wrong codes. Request a new code.' } }; }
        return { value: tokens, result: { err: 'Wrong code - check the digits. ' + left + ' attempt' + (left === 1 ? '' : 's') + ' left.' } };
      }
      const uid2 = t.userId;
      delete tokens[email];
      return { value: tokens, result: { userId: uid2 } };
    });
    if (res2.err) return json(res, 400, { error: res2.err });
    await pool.query('UPDATE users SET password_hash=$2 WHERE id=$1', [res2.userId, await hashPassword(password)]);
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [res2.userId]);
    return json(res, 200, { ok: true, message: 'Password updated' });
  }

  if (pathname === '/api/admin/plans/lock-expired' && method === 'POST') {
    const u = await authUser(req);
    if (!u || !isAdmin(u)) return json(res, 403, { error: 'Forbidden' });
    const locked = await runPlanLock();
    return json(res, 200, { ok: true, locked });
  }

  if (pathname === '/api/admin/audit' && method === 'GET') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const platformLogs = await getCfg('auditLogs', []);
    let businesses = [];
    try {
      businesses = (await pool.query('SELECT id, owner_id, data FROM businesses')).rows.map(bizOut);
      // enrich owner email
      const users = (await pool.query('SELECT id, email FROM users')).rows;
      const byId = Object.fromEntries(users.map((x) => [x.id, x.email]));
      businesses.forEach((b) => {
        if (!b.ownerEmail && b.ownerId && byId[b.ownerId]) b.ownerEmail = byId[b.ownerId];
      });
    } catch (e) {
      console.warn('audit businesses', e.message);
    }
    const derived = deriveAuditFromBusinesses(businesses);
    const q = (qparams.get('q') || '').toLowerCase();
    const bizFilter = qparams.get('businessId') || '';
    // A marketplace/online order is written to the platform log AND derived from the business orders: keep one.
    const orderNums = new Map();
    businesses.forEach((b) => orderNums.set(b.id, (b.orders || []).map((o) => o && o.number).filter(Boolean)));
    const platformOnly = (platformLogs || []).filter((l) => {
      if (!l || (l.action !== 'marketplace_order' && l.action !== 'online_order')) return true;
      const nums = orderNums.get(l.businessId) || [];
      return !nums.some((n) => String(l.detail || '').includes(n));
    });
    // Semantic de-dupe BEFORE redaction (ref still present): same business + action + invoice/ref + user + detail + minute = one event.
    const seen = new Set();
    let logs = [...platformOnly, ...derived].filter((l) => {
      const act = l.action === 'worker' ? 'worker_added' : l.action;
      const key = [l.businessId || l.businessName || '', act, l.ref || '', String(l.user || l.clientEmail || '').toLowerCase(),
        String(l.pub || l.detail || '').replace(/\s+/g, ' ').trim().toLowerCase(), String(l.at || '').slice(0, 16)].join('|');
      const idKey = 'id:' + (l.id || key);
      if (seen.has(key) || seen.has(idKey)) return false;
      seen.add(key); seen.add(idKey);
      return true;
    }).map(redactAuditForAdmin);
    logs.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    if (bizFilter) logs = logs.filter((l) => l.businessId === bizFilter);
    if (q) {
      logs = logs.filter((l) =>
        [l.action, l.detail, l.user, l.businessName, l.clientEmail].join(' ').toLowerCase().includes(q)
      );
    }
    return json(res, 200, {
      logs: logs.slice(0, 1000),
      counts: {
        platform: (platformLogs || []).length,
        derived: derived.length,
        businesses: businesses.length
      }
    });
  }

  if (pathname === '/api/admin/alerts' && method === 'GET') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    return json(res, 200, { alerts: await getCfg('adminAlerts', []) });
  }

  if (pathname === '/api/admin/alerts' && method === 'DELETE') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    let alerts = await getCfg('adminAlerts', []);
    if (body.clearAll) alerts = [];
    else alerts = alerts.filter((a) => a.id !== body.id);
    await setCfg('adminAlerts', alerts);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/pin-lock' && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const bizId = String(body.businessId || '');
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [bizId])).rows[0];
    if (!row) return json(res, 404, { error: 'Business not found' });
    if (!isAdmin(u) && row.owner_id !== u.id) return json(res, 403, { error: 'Forbidden' });
    const b = bizOut(row);
    b.pinLocked = true;
    b.pinFails = Number(body.fails || 2);
    b.pinLockedAt = new Date().toISOString();
    await pool.query('UPDATE businesses SET data=$2::jsonb WHERE id=$1', [bizId, JSON.stringify(b)]);
    const alerts = await getCfg('adminAlerts', []);
    alerts.push({ id: uid(), type: 'pin_locked', businessId: bizId, businessName: b.name || '', ownerId: row.owner_id, at: new Date().toISOString(), message: 'Sales PIN locked after failed attempts: ' + (b.name || bizId) });
    await setCfg('adminAlerts', alerts.slice(-100));
    return json(res, 200, { ok: true, business: b });
  }

  if (pathname === '/api/admin/pin-unlock' && method === 'POST') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const bizId = String(body.businessId || '');
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [bizId])).rows[0];
    if (!row) return json(res, 404, { error: 'Business not found' });
    const b = bizOut(row);
    b.pinLocked = false;
    b.pinFails = 0;
    b.pinLockedAt = null;
    if (body.newPin && /^\d{4,6}$/.test(String(body.newPin))) b.salesPin = String(body.newPin);
    await pool.query('UPDATE businesses SET data=$2::jsonb WHERE id=$1', [bizId, JSON.stringify(b)]);
    return json(res, 200, { ok: true, business: b });
  }


  if (pathname === '/api/support/tickets' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const all = await getCfg('supportTickets', []);
    if (isAdmin(u)) return json(res, 200, { tickets: all });
    return json(res, 200, { tickets: all.filter((t) => t.userId === u.id || t.ownerId === u.id) });
  }

  if (pathname === '/api/support/tickets' && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const all = await getCfg('supportTickets', []);
    const ticket = {
      id: uid(),
      userId: u.id,
      ownerId: u.id,
      email: u.email,
      businessId: body.businessId || null,
      subject: str(body.subject, 200) || 'Support request',
      body: str(body.body, 5000) || '',
      status: 'open',
      priority: body.priority || 'normal',
      createdAt: new Date().toISOString(),
      messages: [{ at: new Date().toISOString(), from: u.email, body: str(body.body, 5000) || '' }]
    };
    all.push(ticket);
    await setCfg('supportTickets', all.slice(-200));
    const alerts = await getCfg('adminAlerts', []);
    alerts.push({ id: uid(), type: 'support_ticket', ticketId: ticket.id, at: ticket.createdAt, message: 'Support ticket: ' + ticket.subject, email: u.email });
    await setCfg('adminAlerts', alerts.slice(-100));
    return json(res, 201, { ticket });
  }

  if (pathname === '/api/support/tickets/reply' && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const all = await getCfg('supportTickets', []);
    const t = all.find((x) => x.id === body.ticketId);
    if (!t) return json(res, 404, { error: 'Ticket not found' });
    if (!isAdmin(u) && t.userId !== u.id) return json(res, 403, { error: 'Forbidden' });
    t.messages = t.messages || [];
    const msg = { at: new Date().toISOString(), from: u.email, body: str(body.body, 5000), admin: isAdmin(u) };
    t.messages.push(msg);
    if (body.status && isAdmin(u)) t.status = body.status;
    if (isAdmin(u) && body.status === 'resolved') t.resolvedAt = new Date().toISOString();
    // Notify the client (ticket owner) so they see the reply in the bell
    if (isAdmin(u) && t.userId) {
      t.clientUnread = true;
      t.lastAdminReplyAt = msg.at;
      const notes = await getCfg('userNotifications', []);
      notes.unshift({
        id: uid(),
        userId: t.userId,
        type: body.status === 'resolved' ? 'ticket_resolved' : 'ticket_reply',
        title: body.status === 'resolved' ? 'Ticket resolved' : 'Support reply',
        body: (str(body.body, 280) || ('Update on: ' + (t.subject || 'your ticket'))),
        ticketId: t.id,
        subject: t.subject || 'Support',
        at: msg.at,
        read: false
      });
      await setCfg('userNotifications', notes.slice(0, 500));
    }
    await setCfg('supportTickets', all);
    return json(res, 200, { ticket: t });
  }

  if (pathname === '/api/notifications' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const all = await getCfg('userNotifications', []);
    const mine = all.filter((n) => n.userId === u.id).slice(0, 80);
    return json(res, 200, { notifications: mine, unread: mine.filter((n) => !n.read).length });
  }

  if (pathname === '/api/notifications/read' && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    const all = await getCfg('userNotifications', []);
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : (body.id ? [String(body.id)] : []);
    const markAll = !!body.all;
    let changed = 0;
    for (const n of all) {
      if (n.userId !== u.id) continue;
      if (markAll || ids.includes(String(n.id))) {
        if (!n.read) { n.read = true; n.readAt = new Date().toISOString(); changed++; }
      }
    }
    // Also clear clientUnread on related tickets
    if (markAll || ids.length) {
      const tickets = await getCfg('supportTickets', []);
      let tChanged = false;
      for (const t of tickets) {
        if (t.userId === u.id && t.clientUnread) {
          if (markAll || ids.some((id) => {
            const n = all.find((x) => String(x.id) === id);
            return n && n.ticketId === t.id;
          })) {
            t.clientUnread = false;
            tChanged = true;
          }
        }
      }
      if (tChanged) await setCfg('supportTickets', tickets);
    }
    await setCfg('userNotifications', all);
    return json(res, 200, { ok: true, marked: changed });
  }

  if (pathname === '/api/admin/platform-stats' && method === 'GET') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const clients = (await pool.query("SELECT * FROM users WHERE role<>'admin'")).rows;
    const bizs = (await pool.query('SELECT * FROM businesses')).rows.map(bizOut);
    const plans = mergePlans(await getCfg('plans', DEFAULT_PLANS));
    const today = fmt(new Date());
    const month = today.slice(0, 7);
    let mrr = 0;
    bizs.forEach((b) => {
      const p = plans[b.plan] || plans.FREE;
      if (!b.suspended && b.plan && b.plan !== 'FREE') mrr += Number(p.price || 0);
    });
    const catCount = {};
    bizs.forEach((b) => {
      (b.categories || []).forEach((c) => { catCount[c] = (catCount[c] || 0) + 1; });
      if (b.categoryLabel) catCount[b.categoryLabel] = (catCount[b.categoryLabel] || 0) + 1;
    });
    return json(res, 200, {
      totals: {
        clients: clients.length,
        businesses: bizs.length,
        active: bizs.filter((b) => !b.suspended).length,
        suspended: bizs.filter((b) => b.suspended).length,
        trial: bizs.filter((b) => (b.plan || 'FREE') === 'FREE').length,
        paid: bizs.filter((b) => b.plan && b.plan !== 'FREE').length,
        workers: bizs.reduce((n, b) => n + ((b.workers || []).length), 0),
        products: bizs.reduce((n, b) => n + ((b.products || []).length), 0),
        mrr,
        arr: mrr * 12,
        newToday: bizs.filter((b) => (b.createdAt || '').slice(0, 10) === today).length,
        newMonth: bizs.filter((b) => (b.createdAt || '').slice(0, 7) === month).length
      },
      planCounts: Object.keys(plans).reduce((o, k) => {
        o[k] = bizs.filter((b) => (b.plan || 'FREE') === k).length;
        return o;
      }, {}),
      categories: catCount,
      plans
    });
  }

  if (pathname === '/api/admin/plans' && method === 'PUT') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    if (body.plans && typeof body.plans === 'object' && !Array.isArray(body.plans)) await setCfg('plans', body.plans);
    return json(res, 200, { plans: mergePlans(await getCfg('plans', DEFAULT_PLANS)) });
  }

  if (pathname === '/api/admin/platform' && method === 'PUT') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const platform = { ...(await getCfg('platform', DEFAULT_PLATFORM)), ...body };
    await setCfg('platform', platform);
    return json(res, 200, { platform });
  }

  if (pathname === '/api/admin/notices' && method === 'POST') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    const notice = { id: uid(), title: str(body.title), body: str(body.body, 5000), date: today() };
    await setCfg('notices', [...(await getCfg('notices', [])), notice]);
    await setCfg('platformUpdate', { at: new Date().toISOString(), title: notice.title, body: notice.body });
    return json(res, 201, { notice });
  }

  if (pathname === '/api/admin/notices' && method === 'DELETE') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const body = await readBody(req);
    await setCfg('notices', (await getCfg('notices', [])).filter((n) => n.id !== body.id));
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/public/shops' && method === 'GET') {
    const r = await pool.query(`SELECT id, owner_id, data - 'orders' - 'customers' - 'quotations' - 'expenses' - 'purchases' - 'cart' AS data FROM businesses`);
    const shops = r.rows.map(bizOut)
      .filter((b) => b.onlineStore !== false && b.name && !b.suspended && !planBlocked(b))
      .map((b) => ({
        id: b.id, name: b.name, color: b.color, phone: b.phone, address: b.address, categoryLabel: b.categoryLabel,
        productCount: (b.products || []).filter((p) => p.active !== false && (p.stock || 0) > 0).length
      }));
    return json(res, 200, { shops });
  }

  const shopMatch = pathname.match(/^\/api\/public\/shops\/([^/]+)$/);
  if (shopMatch && method === 'GET') {
    const r = await pool.query(`SELECT id, owner_id, data - 'orders' - 'customers' - 'quotations' - 'expenses' - 'purchases' - 'cart' AS data FROM businesses WHERE id=$1`, [shopMatch[1]]);
    const b = r.rows[0] && bizOut(r.rows[0]);
    if (!b || b.onlineStore === false || b.suspended || planBlocked(b)) return json(res, 404, { error: 'Shop not found' });
    return json(res, 200, {
      shop: {
        id: b.id, name: b.name, color: b.color, phone: b.phone, address: b.address, categoryLabel: b.categoryLabel,
        products: (b.products || []).filter((p) => p.active !== false && (p.stock || 0) > 0).map(publicProduct),
        payments: { till: b.payments?.till || b.payinfo, provider: b.payments?.provider }
      }
    });
  }

  const orderMatch = pathname.match(/^\/api\/public\/shops\/([^/]+)\/orders$/);
  if (orderMatch && method === 'POST') {
    if (limited('order:' + ip, 15, 600000)) return json(res, 429, { error: 'Too many orders, try again later' });
    const body = await readBody(req);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 50) return json(res, 400, { error: 'Order needs 1–50 items' });
    const out = await withBiz(orderMatch[1], async (b) => {
      if (b.onlineStore === false || b.suspended || planBlocked(b)) return { status: 404, body: { error: 'Shop not found' } };
      const products = b.products || [];
      let total = 0;
      const lines = [];
      for (const it of items) {
        const qty = Number(it.qty);
        const p = products.find((x) => x.id === it.product_id);
        if (!p || p.active === false || !Number.isInteger(qty) || qty < 1 || qty > 1000) {
          return { status: 400, body: { error: 'Invalid item in order' } };
        }
        if ((p.stock || 0) < qty) return { status: 409, body: { error: `Not enough stock for ${p.name || 'item'}` } };
        const price = Number(p.price ?? p.sellPrice ?? it.price);
        if (!Number.isFinite(price) || price < 0) return { status: 400, body: { error: 'Invalid price' } };
        total += price * qty;
        lines.push({ name: str(p.name), qty, price, product_id: p.id, unit: p.unit || 'pc', p });
      }
      lines.forEach((l) => { l.p.stock = Math.max(0, (l.p.stock || 0) - l.qty); });
      b.onlineN = (b.onlineN || 0) + 1;
      b.orderN = (b.orderN || 0) + 1;
      const order = {
        id: uid(), number: 'WEB-' + String(b.onlineN).padStart(4, '0'), date: today(),
        items: lines.map(({ p, ...rest }) => rest), total: Math.round(total * 100) / 100,
        status: 'PENDING', // payment is confirmed by the shop owner, never by the customer
        payMethod: str(body.payMethod || 'mpesa', 30), phone: str(body.phone, 40), customerName: str(body.customerName),
        fulfillment: body.fulfillment === 'delivery' ? 'delivery' : 'pickup', deliveryAddress: str(body.deliveryAddress, 300),
        receipt: str(body.receipt || 'PENDING-PAY', 60), source: 'online',
        // same shape the owner's "Online orders" screen uses for orders placed from the shop page
        method: str(body.payMethod || 'mpesa', 30), orderStatus: 'NEW', paymentStatus: 'PENDING',
        deliveryFee: body.fulfillment === 'delivery' ? (Number(b.deliveryFee) || 0) : 0
      };
      b.orders = [...(b.orders || []), order];
      return { save: b, status: 201, body: { order } };
    });
    return json(res, out.status, out.body);
  }


  if (pathname.match(/^\/api\/businesses\/[^/]+\/backup$/) && method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const id = pathname.split('/')[3];
    const row = (await pool.query('SELECT * FROM businesses WHERE id=$1', [id])).rows[0];
    if (!row) return json(res, 404, { error: 'Not found' });
    if (!isAdmin(u) && row.owner_id !== u.id) return json(res, 403, { error: 'Forbidden' });
    const body = await readBody(req);
    const b = bizOut(row);
    const email = String((isAdmin(u) && body.email) || u.email || '').toLowerCase().trim();
    if (!email) return json(res, 400, { error: 'Email required for backup folder' });
    const written = writeBusinessBackupFile(email, b);
      b.lastAutoBackupAt = new Date().toISOString();
      await pool.query('UPDATE businesses SET data=$2::jsonb WHERE id=$1', [id, JSON.stringify(b)]);
    let mail = { sent: false, reason: 'not requested' };
    if (body.sendEmail) {
      const raw = fs.readFileSync(written.filePath, 'utf8');
      mail = await emailBackupOptional(
        email,
        'BusinessHub backup — ' + (b.name || id),
        'Your business backup is attached and also stored under BusinessHub cloud folder for ' + email + '.\nFile: ' + written.name,
        written.name,
        raw
      );
    }
    return json(res, 200, {
      ok: true,
      folder: 'businesshub/' + safeEmailDir(email),
      file: written.name,
      relative: written.relative,
      email,
      mail
    });
  }

  if (pathname === '/api/backups/mine' && method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { error: 'Unauthorized' });
    const email = u.email;
    const dir = path.join(BACKUP_ROOT, safeEmailDir(email));
    let files = [];
    try {
      if (fs.existsSync(dir)) {
        files = fs.readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => {
            const st = fs.statSync(path.join(dir, f));
            return { name: f, size: st.size, at: st.mtime.toISOString(), folder: 'businesshub/' + safeEmailDir(email) };
          })
          .sort((a, b) => (a.at < b.at ? 1 : -1));
      }
    } catch (e) {}
    return json(res, 200, { email, folder: 'businesshub/' + safeEmailDir(email), files });
  }

  if (pathname === '/api/admin/backup' && method === 'GET') {
    const u = await authUser(req);
    if (!isAdmin(u)) return json(res, 403, { error: 'Admin only' });
    const users = (await pool.query('SELECT * FROM users ORDER BY created_at')).rows
      .map((x) => ({ ...publicUser(x), passwordHash: x.password_hash }));
    const businesses = (await pool.query('SELECT * FROM businesses ORDER BY created_at')).rows.map(bizOut);
    return json(res, 200, {
      type: 'businesshub_admin_backup', version: 2, exportedAt: new Date().toISOString(),
      data: {
        users, businesses, plans: mergePlans(await getCfg('plans', DEFAULT_PLANS)), platform: await getCfg('platform', DEFAULT_PLATFORM),
        notices: await getCfg('notices', [])
      }
    });
  }


  /* ===== Marketplace discovery APIs ===== */
  if (pathname === '/api/marketplace/search' && method === 'GET') {
    const q = qparams.get('q') || qparams.get('query') || '';
    const all = await loadAllBusinesses();
    const offers = listMarketOffers(all, q);
    const groups = groupOffersByProduct(offers);
    return json(res, 200, { q, count: groups.length, results: groups.slice(0, 100) });
  }
  if (pathname === '/api/marketplace/product' && method === 'GET') {
    const key = String(qparams.get('key') || qparams.get('slug') || '');
    if (!key) return json(res, 400, { error: 'key required' });
    const all = await loadAllBusinesses();
    const groups = groupOffersByProduct(listMarketOffers(all, ''));
    const g = groups.find((x) => x.key === key || x.slug === key);
    if (!g) return json(res, 404, { error: 'Product not found' });
    return json(res, 200, { product: g });
  }
  if (pathname.match(/^\/api\/marketplace\/product\/[^/]+$/) && method === 'GET') {
    const key = decodeURIComponent(pathname.split('/').pop());
    const all = await loadAllBusinesses();
    const groups = groupOffersByProduct(listMarketOffers(all, ''));
    const g = groups.find((x) => x.key === key || x.slug === key);
    if (!g) return json(res, 404, { error: 'Product not found' });
    return json(res, 200, { product: g });
  }
  if (pathname === '/api/marketplace/categories' && method === 'GET') {
    const all = await loadAllBusinesses();
    const cats = {};
    listMarketOffers(all, '').forEach((o) => {
      const c = o.product.category || 'General';
      cats[c] = (cats[c] || 0) + 1;
    });
    return json(res, 200, { categories: Object.entries(cats).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) });
  }
  if (pathname === '/api/marketplace/stores' && method === 'GET') {
    const all = await loadAllBusinesses();
    const stores = all.filter(isMarketSeller).map(publicStore);
    return json(res, 200, { stores });
  }
  if (pathname.match(/^\/api\/marketplace\/stores\/[^/]+$/) && method === 'GET') {
    const slug = decodeURIComponent(pathname.split('/').pop());
    const all = await loadAllBusinesses();
    const b = all.find((x) => isMarketSeller(x) && (publicStore(x).slug === slug || x.id === slug));
    if (!b) return json(res, 404, { error: 'Store not found' });
    const store = publicStore(b);
    const products = (b.products || []).filter((p) => p.active !== false && p.online !== false && ((p.stock || 0) > 0 || p.allowZeroStock))
      .map((p) => publicProduct({ ...p, marketKey: p.marketKey || productMatchKey(p) }));
    return json(res, 200, { store, products });
  }
  if (pathname === '/api/marketplace/checkout' && method === 'POST') {
    if (limited('mkt:' + ip, 20, 600000)) return json(res, 429, { error: 'Too many checkouts' });
    const body = await readBody(req);
    const storeId = body.storeId;
    const items = Array.isArray(body.items) ? body.items : [];
    if (!storeId || !items.length) return json(res, 400, { error: 'storeId and items required' });
    const mcfg = await getMarketplaceCfg();
    // read-modify-write under a row lock: parallel checkouts cannot oversell, and the owner's data is never overwritten by a stale copy
    const out = await withBiz(String(storeId), async (b) => {
      if (!isMarketSeller(b)) return { status: 400, body: { error: 'Store not accepting online orders' } };
      const orderItems = [];
      for (const it of items.slice(0, 50)) {
        const p = (b.products || []).find((x) => x.id === it.productId || x.id === it.id);
        if (!p || p.active === false || p.online === false) return { status: 400, body: { error: 'Product unavailable: ' + (it.name || it.productId || it.id) } };
        const qty = Math.round(Number(it.qty) * 10000) / 10000;
        if (!isFinite(qty) || qty <= 0 || qty > 1000) return { status: 400, body: { error: 'Invalid quantity for ' + p.name } };
        orderItems.push({ p, qty });
      }
      // total demand per product (same product may appear on several lines)
      const need = {};
      orderItems.forEach(({ p, qty }) => { need[p.id] = (need[p.id] || 0) + qty; });
      for (const id of Object.keys(need)) {
        const p = b.products.find((x) => x.id === id);
        if ((Number(p.stock) || 0) < need[id] && p.allowZeroStock !== true) return { status: 400, body: { error: 'Insufficient stock for ' + p.name } };
      }
      const lines = orderItems.map(({ p, qty }) => ({ product_id: p.id, name: p.name, qty, price: Number(p.price) || 0, unit: p.unit || 'pc' }));
      Object.keys(need).forEach((id) => {
        const p = b.products.find((x) => x.id === id);
        p.stock = Math.max(0, Math.round(((Number(p.stock) || 0) - need[id]) * 10000) / 10000);
      });
      const fee = Number((b.marketplace || {}).deliveryFee || 0);
      const fulfill = body.fulfill === 'pickup' ? 'pickup' : 'delivery';
      const itemsSubtotal = Math.round(lines.reduce((s, l) => s + l.price * l.qty, 0) * 100) / 100;
      const deliveryFee = fulfill === 'delivery' ? fee : 0;
      const comm = calcCommission(mcfg, b.plan, itemsSubtotal, deliveryFee);
      const order = {
        id: uid(),
        number: 'MKT-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(1).toString('hex').toUpperCase(),
        date: today(),
        createdAt: new Date().toISOString(),
        source: 'marketplace',
        orderStatus: 'NEW',
        status: 'unpaid',
        payment: String(body.payMethod || 'mpesa').slice(0, 30),
        paymentStatus: 'pending',
        fulfill,
        customer: String(body.customerName || body.name || 'Marketplace customer').slice(0, 120),
        phone: String(body.phone || '').slice(0, 30),
        address: String(body.address || '').slice(0, 300),
        items: lines,
        subtotal: itemsSubtotal,
        total: Math.round((itemsSubtotal + deliveryFee) * 100) / 100,
        deliveryFee,
        notes: String(body.notes || '').slice(0, 500),
        commission: { enabled: !!mcfg.commissionEnabled, rate: comm.rate, amount: comm.amount, currency: 'KES' },
        platformCommission: comm.amount,
        sellerNet: money2(itemsSubtotal + deliveryFee - comm.amount)
      };
      if (!b.orders) b.orders = [];
      b.orders.unshift(order);
      b.updatedAt = new Date().toISOString();
      return { save: b, status: 200, body: { ok: true, order: { id: order.id, number: order.number, total: order.total, storeId: b.id, storeName: b.name } }, audit: { b, order } };
    });
    if (out.audit) {
      await appendPlatformAudit({
        action: 'marketplace_order',
        detail: `${out.audit.b.name}: ${out.audit.order.number} total ${out.audit.order.total}`,
        businessId: out.audit.b.id,
        businessName: out.audit.b.name,
        user: out.audit.order.customer || out.audit.order.phone || 'customer',
        source: 'marketplace'
      });
    }
    return json(res, out.status || 200, out.body);
  }
  if (pathname === '/api/marketplace/admin/stats' && method === 'GET') {
    const c = await requireAuth(req);
    if (!c || !c.isAdmin) return json(res, 401, { error: 'Admin only' });
    const all = await loadAllBusinesses();
    const sellers = all.filter(isMarketSeller);
    const offers = listMarketOffers(all, '');
    const groups = groupOffersByProduct(offers);
    return json(res, 200, {
      sellers: sellers.length,
      products: groups.length,
      offers: offers.length,
      stores: sellers.map(publicStore)
    });
  }


  if (pathname === '/api/marketplace/config' && method === 'GET') {
    const c = await requireAuth(req);
    // public-safe subset for sellers; full for admin
    const cfg = await getMarketplaceCfg();
    if (c && c.isAdmin) return json(res, 200, { config: cfg });
    return json(res, 200, {
      config: {
        commissionEnabled: cfg.commissionEnabled,
        commissionPercent: cfg.commissionPercent,
        commissionMinKes: cfg.commissionMinKes,
        commissionMaxKes: cfg.commissionMaxKes,
        commissionOnDeliveryFee: cfg.commissionOnDeliveryFee,
        planRates: cfg.planRates || {},
        payoutNotes: cfg.payoutNotes || ''
      }
    });
  }
  if (pathname === '/api/marketplace/config' && method === 'PUT') {
    const c = await requireAuth(req);
    if (!c || !c.isAdmin) return json(res, 401, { error: 'Admin only' });
    const body = await readBody(req);
    const cur = await getMarketplaceCfg();
    const next = {
      ...cur,
      commissionEnabled: body.commissionEnabled != null ? !!body.commissionEnabled : cur.commissionEnabled,
      commissionPercent: body.commissionPercent != null ? Number(body.commissionPercent) : cur.commissionPercent,
      commissionMinKes: body.commissionMinKes != null ? Number(body.commissionMinKes) : cur.commissionMinKes,
      commissionMaxKes: body.commissionMaxKes != null ? Number(body.commissionMaxKes) : cur.commissionMaxKes,
      commissionOnDeliveryFee: body.commissionOnDeliveryFee != null ? !!body.commissionOnDeliveryFee : cur.commissionOnDeliveryFee,
      planRates: body.planRates && typeof body.planRates === 'object' ? body.planRates : (cur.planRates || {}),
      payoutNotes: body.payoutNotes != null ? String(body.payoutNotes) : cur.payoutNotes,
      merchantFeedEnabled: body.merchantFeedEnabled != null ? !!body.merchantFeedEnabled : cur.merchantFeedEnabled
    };
    await setCfg('marketplace', next);
    return json(res, 200, { ok: true, config: next });
  }

  /* Google Merchant Center product feed (XML) */
  if ((pathname === '/feeds/google-merchant.xml' || pathname === '/api/marketplace/google-merchant.xml') && method === 'GET') {
    const cfg = await getMarketplaceCfg();
    if (cfg.merchantFeedEnabled === false) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Merchant feed disabled');
    }
    const base = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '') || ('https://' + (req.headers.host || 'localhost'));
    const all = await loadAllBusinesses();
    const offers = listMarketOffers(all, '');
    // One feed entry per seller offer (unique id per store+product)
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n`;
    xml += `<title>MyBusinessHub Marketplace</title>\n<link>${escapeHtml(base)}/marketplace</link>\n`;
    xml += `<description>Products from MyBusinessHub participating sellers</description>\n`;
    const seen = new Set();
    for (const o of offers.slice(0, 20000)) {
      const id = String(o.store.id) + '_' + String(o.product.id || o.key);
      if (seen.has(id)) continue;
      seen.add(id);
      const title = o.product.name || 'Product';
      const desc = o.product.description || o.product.sub || title;
      const link = base + '/product/' + encodeURIComponent(o.key);
      const image = o.product.image || (base + '/logo-mark.png');
      const availability = (o.stock > 0) ? 'in_stock' : 'out_of_stock';
      const price = (Number(o.price) || 0).toFixed(2) + ' KES';
      const brand = o.product.brand || o.store.name || 'MyBusinessHub';
      const condition = 'new';
      const gtin = o.product.barcode || '';
      const mpn = o.product.sku || o.product.model || '';
      xml += `<item>\n`;
      xml += `<g:id>${escapeHtml(id)}</g:id>\n`;
      xml += `<g:title>${escapeHtml(title).slice(0, 150)}</g:title>\n`;
      xml += `<g:description>${escapeHtml(desc).slice(0, 5000)}</g:description>\n`;
      xml += `<g:link>${escapeHtml(link)}</g:link>\n`;
      xml += `<g:image_link>${escapeHtml(image)}</g:image_link>\n`;
      xml += `<g:availability>${availability}</g:availability>\n`;
      xml += `<g:price>${price}</g:price>\n`;
      xml += `<g:condition>${condition}</g:condition>\n`;
      xml += `<g:brand>${escapeHtml(brand).slice(0, 70)}</g:brand>\n`;
      if (gtin) xml += `<g:gtin>${escapeHtml(String(gtin))}</g:gtin>\n`;
      if (mpn) xml += `<g:mpn>${escapeHtml(String(mpn))}</g:mpn>\n`;
      xml += `<g:identifier_exists>${gtin || mpn ? 'yes' : 'no'}</g:identifier_exists>\n`;
      xml += `<g:seller_name>${escapeHtml(o.store.name)}</g:seller_name>\n`;
      if (o.store.location) xml += `<g:custom_label_0>${escapeHtml(o.store.location).slice(0, 100)}</g:custom_label_0>\n`;
      xml += `</item>\n`;
    }
    xml += `</channel>\n</rss>`;
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=600'
    });
    return res.end(xml);
  }


  if (pathname === '/sitemap.xml' && method === 'GET') {
    const base = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '') || ('https://' + (req.headers.host || 'localhost'));
    const all = await loadAllBusinesses();
    const groups = groupOffersByProduct(listMarketOffers(all, ''));
    const stores = all.filter(isMarketSeller).map(publicStore);
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
    xml += `<url><loc>${base}/marketplace</loc><changefreq>hourly</changefreq></url>\n`;
    stores.forEach((st) => { xml += `<url><loc>${base}/store/${encodeURIComponent(st.slug)}</loc><changefreq>daily</changefreq></url>\n`; });
    groups.slice(0, 5000).forEach((g) => { xml += `<url><loc>${base}/product/${encodeURIComponent(g.slug)}</loc><changefreq>daily</changefreq></url>\n`; });
    xml += `</urlset>`;
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    return res.end(xml);
  }

  if ((pathname === '/marketplace' || pathname === '/search' || pathname.startsWith('/product/') || pathname.startsWith('/store/') ||
      pathname === '/feeds/google-merchant.xml') && method === 'GET') {
    const base = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '') || ('https://' + (req.headers.host || 'localhost'));
    const all = await loadAllBusinesses();
    if (pathname === '/marketplace' || pathname === '/search') {
      const q = qparams.get('q') || '';
      const groups = groupOffersByProduct(listMarketOffers(all, q)).slice(0, 48);
      const body = `<h1>Marketplace</h1>
        <p class="muted">${q ? 'Results for “' + escapeHtml(q) + '”' : 'Compare prices from MyBusinessHub sellers'}</p>
        <div class="grid">${groups.map((g) => `
          <a class="card" href="/product/${encodeURIComponent(g.slug)}" style="text-decoration:none;color:inherit">
            <div class="price">From KES ${g.minPrice.toLocaleString()}</div>
            <div style="font-weight:600;margin-top:6px">${escapeHtml(g.name)}</div>
            <div class="muted">${g.sellerCount} seller${g.sellerCount === 1 ? '' : 's'}</div>
          </a>`).join('') || '<p>No products yet. Sellers can enable Marketplace in Settings.</p>'}
        </div>
        <p class="muted" style="margin-top:24px"><a href="/#view=marketplace">Open app marketplace</a></p>`;
      const html = marketHtmlPage({
        title: (q ? q + ' — ' : '') + 'MyBusinessHub Marketplace',
        description: 'Compare prices and buy from multiple MyBusinessHub businesses in Kenya.',
        canonical: base + pathname + (q ? ('?q=' + encodeURIComponent(q)) : ''),
        body,
        jsonLd: JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: 'MyBusinessHub Marketplace',
          url: base + '/marketplace',
          potentialAction: { '@type': 'SearchAction', target: base + '/search?q={search_term_string}', 'query-input': 'required name=search_term_string' }
        })
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (pathname.startsWith('/product/')) {
      const key = decodeURIComponent(pathname.replace('/product/', ''));
      const groups = groupOffersByProduct(listMarketOffers(all, ''));
      const g = groups.find((x) => x.key === key || x.slug === key);
      if (!g) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<h1>Product not found</h1><a href="/marketplace">Marketplace</a>'); }
      const offersHtml = g.offers.map((o) => `<tr>
        <td><a href="/store/${encodeURIComponent(o.storeSlug)}">${escapeHtml(o.storeName)}</a><div class="muted">${escapeHtml(o.location || '')}</div></td>
        <td class="price">KES ${Number(o.price).toLocaleString()}</td>
        <td>${o.stock > 0 ? o.stock + ' in stock' : 'Out of stock'}</td>
        <td>Delivery KES ${Number(o.deliveryFee || 0).toLocaleString()}${o.pickup ? ' · Pickup' : ''}</td>
        <td><a class="btn" href="/#view=marketplace&buy=${encodeURIComponent(g.key)}:${encodeURIComponent(o.storeId)}:${encodeURIComponent(o.productId)}">Buy</a></td>
      </tr>`).join('');
      const body = `<p class="muted"><a href="/marketplace">← Marketplace</a></p>
        <h1>${escapeHtml(g.name)}</h1>
        <p class="muted">${escapeHtml(g.brand || '')} ${escapeHtml(g.category || '')}</p>
        <p>${escapeHtml(g.description || '')}</p>
        <div class="card"><table><thead><tr><th>Seller</th><th>Price</th><th>Stock</th><th>Delivery</th><th></th></tr></thead>
        <tbody>${offersHtml}</tbody></table></div>`;
      const jsonLd = JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: g.name,
        description: g.description || g.name,
        offers: g.offers.map((o) => ({
          '@type': 'Offer',
          price: o.price,
          priceCurrency: 'KES',
          availability: o.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
          seller: { '@type': 'Organization', name: o.storeName }
        }))
      });
      const html = marketHtmlPage({
        title: g.name + ' — compare prices | MyBusinessHub',
        description: `Compare ${g.sellerCount} sellers for ${g.name}. From KES ${g.minPrice}.`,
        canonical: base + '/product/' + encodeURIComponent(g.slug),
        body,
        jsonLd
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (pathname.startsWith('/store/') ||
      pathname === '/feeds/google-merchant.xml') {
      const slug = decodeURIComponent(pathname.replace('/store/', ''));
      const b = all.find((x) => isMarketSeller(x) && (publicStore(x).slug === slug || x.id === slug));
      if (!b) { res.writeHead(404); return res.end('Store not found'); }
      const st = publicStore(b);
      const products = (b.products || []).filter((p) => p.active !== false && p.online !== false && (p.stock || 0) > 0);
      const body = `<h1>${escapeHtml(st.name)}</h1>
        <p class="muted">${escapeHtml(st.location)} · ${st.pickup ? 'Pickup available' : ''} · Delivery fee KES ${st.deliveryFee}</p>
        <p>${escapeHtml(st.description)}</p>
        <div class="grid">${products.map((p) => {
          const key = p.marketKey || productMatchKey(p);
          return `<a class="card" href="/product/${encodeURIComponent(key)}" style="text-decoration:none;color:inherit">
            <div style="font-weight:600">${escapeHtml(p.name)}</div>
            <div class="price">KES ${Number(p.price || 0).toLocaleString()}</div>
            <div class="muted">${p.stock || 0} in stock</div>
          </a>`;
        }).join('')}</div>`;
      const html = marketHtmlPage({
        title: st.name + ' | MyBusinessHub Store',
        description: st.description || ('Shop ' + st.name),
        canonical: base + '/store/' + encodeURIComponent(st.slug),
        body,
        jsonLd: JSON.stringify({ '@context': 'https://schema.org', '@type': 'Store', name: st.name, address: st.location, telephone: st.phone })
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
  }


  return json(res, 404, { error: 'Not found' });
}

/* ---------- static files ---------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
/* The service worker's cache name is derived from the files themselves, so every deployment (any change to the app files)
   gives clients a new worker and they update automatically - no manual version bump needed. */
const APP_VERSION = (() => { try { return require('./package.json').version; } catch (e) { return '0.0.0'; } })();
let _swVer = { key: '', ver: '' };
function swVersion(dir) {
  try {
    const names = ['index.html', 'sw.js', 'manifest.webmanifest', 'manifest.json'];
    const key = names.map((n) => { try { const st = fs.statSync(path.join(dir, n)); return n + st.mtimeMs + ':' + st.size; } catch (e) { return n; } }).join('|');
    if (key === _swVer.key) return _swVer.ver;
    const ver = require('crypto').createHash('sha1').update(key).digest('hex').slice(0, 10);
    _swVer = { key, ver };
    return ver;
  } catch (e) { return 'static'; }
}
/* index.html carries its own version/build (window.BH_APP) so the app can tell when the server has a newer one */
let _htmlCache = { ver: '', raw: null, gz: null };
function indexHtmlBody() {
  const ver = swVersion(PUBLIC);
  if (_htmlCache.ver !== ver || !_htmlCache.raw) {
    const text = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').split('__BH_VERSION__').join(APP_VERSION).split('__BH_BUILD__').join(ver);
    const raw = Buffer.from(text, 'utf8');
    _htmlCache = { ver, raw, gz: zlib.gzipSync(raw) };
  }
  return _htmlCache;
}
function sendFile(req, res, file) {
  const ext = path.extname(file).toLowerCase();
  if (file === path.join(PUBLIC, 'index.html')) {
    const h = indexHtmlBody();
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': (gz ? h.gz : h.raw).length };
    if (gz) { headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; }
    res.writeHead(200, headers);
    return res.end(gz ? h.gz : h.raw);
  }
  if (path.basename(file) === 'sw.js') {
    let body = fs.readFileSync(file, 'utf8').replace(/const CACHE = '[^']*';/, "const CACHE = 'bh-offline-" + swVersion(path.dirname(file)) + "';");
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache, max-age=0', 'Content-Length': buf.length });
    return res.end(buf);
  }
  const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': (ext === '.html' || path.basename(file) === 'sw.js' || ext === '.webmanifest') ? 'no-cache' : 'public, max-age=3600' };
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && ['.html', '.js', '.css', '.json', '.svg'].includes(ext);
  if (gz) { headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; }
  res.writeHead(200, headers);
  const s = fs.createReadStream(file);
  s.on('error', () => res.destroy());
  (gz ? s.pipe(zlib.createGzip()) : s).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    let pathname = url.pathname;
    if (
      pathname.startsWith('/api/') ||
      pathname === '/sitemap.xml' ||
      pathname === '/marketplace' ||
      pathname === '/search' ||
      pathname.startsWith('/product/') ||
      pathname.startsWith('/store/') ||
      pathname === '/feeds/google-merchant.xml'
    ) return await handleApi(req, res, pathname);

    if (pathname === '/') pathname = '/index.html';
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
    const file = path.resolve(PUBLIC, '.' + path.normalize('/' + decoded));
    if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(req, res, file);
    const index = path.join(PUBLIC, 'index.html');
    if (!path.extname(decoded) && fs.existsSync(index)) return sendFile(req, res, index); // SPA routes only
    if (path.extname(decoded)) { res.writeHead(404); return res.end('Not found'); }
    if (fs.existsSync(index)) return sendFile(req, res, index);
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error' });
  }
});


/** Auto-backup every 2 days (checks every 6 hours). Saves under data/businesshub/<email>/ */
const AUTO_BACKUP_INTERVAL_MS = 2 * 24 * 60 * 60 * 1000;
async function runScheduledBusinessBackups() {
  try {
    const rows = (await pool.query('SELECT id, owner_id, data FROM businesses')).rows;
    const users = (await pool.query('SELECT id, email FROM users')).rows;
    const byId = Object.fromEntries(users.map(u => [u.id, u.email]));
    const now = Date.now();
    let n = 0;
    for (const row of rows) {
      let b = row.data;
      if (typeof b === 'string') { try { b = JSON.parse(b); } catch { continue; } }
      if (!b || typeof b !== 'object') continue;
      if (b.autoBackup === false) continue;
      b.id = b.id || row.id;
      const last = b.lastAutoBackupAt ? Date.parse(b.lastAutoBackupAt) : 0;
      if (last && !Number.isNaN(last) && (now - last) < AUTO_BACKUP_INTERVAL_MS) continue;
      const email = byId[row.owner_id] || b.ownerEmail || '';
      if (!email) continue;
      try {
        writeBusinessBackupFile(email, b);
        b.lastAutoBackupAt = new Date().toISOString();
        await pool.query('UPDATE businesses SET data=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(b)]);
        n++;
      } catch (e) {
        console.warn('[auto-backup] fail', row.id, e.message);
      }
    }
    // Admin/platform snapshot every 2 days
    try {
      const cfg = await getCfg('last_admin_auto_backup', null);
      const lastAd = cfg ? Date.parse(cfg) : 0;
      if (!lastAd || (now - lastAd) >= AUTO_BACKUP_INTERVAL_MS) {
        const dir = ensureBackupDir('_platform');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const businesses = (await pool.query('SELECT * FROM businesses ORDER BY created_at')).rows;
        const payload = {
          type: 'businesshub_admin_backup',
          version: 3,
          exportedAt: new Date().toISOString(),
          auto: true,
          data: {
            users: (await pool.query('SELECT id,email,name,role,created_at FROM users')).rows,
            businesses: businesses.map(r => {
              let d = r.data; if (typeof d === 'string') try { d = JSON.parse(d); } catch { d = {}; }
              return d;
            })
          }
        };
        fs.writeFileSync(path.join(dir, 'platform_auto_' + stamp + '.json'), JSON.stringify(payload, null, 2));
        fs.readdirSync(dir).filter((f) => f.startsWith('platform_auto_')).sort().reverse().slice(BACKUP_KEEP).forEach((f) => fs.unlinkSync(path.join(dir, f)));
        await setCfg('last_admin_auto_backup', new Date().toISOString());
        console.log('[auto-backup] platform snapshot saved');
      }
    } catch (e) {
      console.warn('[auto-backup] platform', e.message);
    }
    if (n) console.log('[auto-backup] businesses saved:', n);
  } catch (e) {
    console.warn('[auto-backup]', e.message);
  }
}
function startAutoBackupScheduler() {
  setTimeout(() => { runExpiryReminders().catch((e) => console.warn('expiry reminders', e.message)); }, 40000);
  setInterval(() => { runExpiryReminders().catch((e) => console.warn('expiry reminders', e.message)); }, 6 * 60 * 60 * 1000);
  setTimeout(() => { runPlanLock().catch((e) => console.warn('plan lock', e.message)); }, 15000);
  setInterval(() => { runPlanLock().catch((e) => console.warn('plan lock', e.message)); }, 60 * 60 * 1000);
  setTimeout(() => { runScheduledBusinessBackups().catch(() => {}); }, 20000);
  setInterval(() => { runScheduledBusinessBackups().catch(() => {}); }, 6 * 60 * 60 * 1000);
}

init()
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => console.log(`MyBusinessHub running on port ${PORT}`));
    startAutoBackupScheduler();
    console.log('[auto-backup] scheduler started (every 2 days)');
  })
  .catch((e) => { console.error('Startup failed:', e.message); process.exit(1); });

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => pool.end().finally(() => process.exit(0))));
}
