const B=process.env.BASE_URL||'http://localhost:3847';let pass=0,fail=0;
const ok=(n,c,x)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n+(c?'':'  -> '+JSON.stringify(x)))};
async function f(m,p,body,tok,hdr={}){const r=await fetch(B+p,{method:m,headers:{'Content-Type':'application/json',...(tok?{Authorization:'Bearer '+tok}:{}),...hdr},body:body?JSON.stringify(body):undefined});let j={};try{j=await r.json()}catch{};return{s:r.status,j}}
(async()=>{
let r=await f('POST','/api/login',{email:(process.env.ADMIN_EMAIL||'admin@test.com'),password:(process.env.ADMIN_PASSWORD||'Adminpass123'),adminOnly:true});ok('admin login',r.s===200&&r.j.isAdmin,r);const A=r.j.token;
r=await f('POST','/api/login',{email:(process.env.ADMIN_EMAIL||'admin@test.com'),password:'bad'});ok('bad login 401',r.s===401);
{ // version stamp: /api/version and the page served at / must agree, and no placeholders may leak out
  const v=(await f('GET','/api/version')).j;
  ok('version: /api/version has version + build',typeof v.version==='string'&&/^[0-9a-f]{6,}$/.test(v.build||''),v);
  const html=await (await fetch(B+'/',{headers:{'Accept-Encoding':'identity'}})).text();
  ok('version: page is stamped with the same version+build',html.includes("window.BH_APP={version:'"+v.version+"',build:'"+v.build+"'}"));
  ok('version: no placeholder left in the served page',!html.includes('__BH_VERSION__')&&!html.includes('__BH_BUILD__'));
  const gz=await fetch(B+'/index.html');ok('version: gzip/plain pages are identical in length class',(await gz.text()).length===html.length);
  const sw=await (await fetch(B+'/sw.js')).text();ok('version: service worker cache is named after the build',sw.includes("'bh-offline-"+v.build+"'"));
}
r=await f('POST','/api/admin/register',{});ok('admin signup disabled',r.s===403);
r=await f('POST','/api/register',{email:'bad',password:'x'});ok('register validation',r.s===400);
r=await f('POST','/api/register',{email:'Own1@test.com',password:'password1',name:'Own One',phone:'0700'});ok('register',r.s===201,r);const T=r.j.token,U=r.j.user.id;
r=await f('POST','/api/register',{email:'own1@test.com',password:'password1'});ok('dup email 409',r.s===409);
r=await f('POST','/api/login',{email:'own1@test.com',password:'password1',adminOnly:true});ok('owner adminOnly 403',r.s===403);
r=await f('GET','/api/me',null,T);ok('me',r.s===200&&r.j.plans.PRO&&!r.j.isAdmin,r);
r=await f('GET','/api/me');ok('me unauth 401',r.s===401);
r=await f('POST','/api/businesses',{name:'Shop A',categories:['electrical'],plan:'ENTERPRISE',color:'#111'},T);ok('create biz',r.s===201&&r.j.business.plan==='FREE'&&r.j.business.name==='Shop A',r);const BID=r.j.business.id;
r=await f('POST','/api/businesses',{name:'Shop B'},T);ok('FREE biz limit 403',r.s===403,r);
r=await f('POST','/api/businesses',{name:'x'},A);ok('admin cannot create',r.s===403);
const prods=[{id:'p1',name:'Cable',price:100,stock:10,cost:50,active:true},{id:'p2',name:'Bulb',price:50,stock:5,active:true}];
r=await f('PUT','/api/businesses/'+BID,{products:prods,plan:'BUSINESS',suspended:true,workers:[{id:'w1'},{id:'w2'}]},T);
ok('owner save; plan locked',r.s===200&&r.j.business.plan==='FREE'&&!r.j.business.suspended&&r.j.business.products.length===2,r.j);
ok('worker limit FREE=1',r.j.business.workers.length===1,r.j.business.workers);
r=await f('GET','/api/public/shops');ok('public shops list',r.s===200&&r.j.shops.length===1&&r.j.shops[0].productCount===2,r);
r=await f('GET','/api/public/shops/'+BID);ok('public shop no cost leak',r.s===200&&r.j.shop.products.length===2&&r.j.shop.products[0].cost===undefined,r.j);
r=await f('POST','/api/public/shops/'+BID+'/orders',{items:[{product_id:'p1',qty:3,price:1}],customerName:'C',phone:'07'});ok('online order uses server price',r.s===201&&r.j.order.total===300&&r.j.order.status==='PENDING',r);
r=await f('POST','/api/public/shops/'+BID+'/orders',{items:[{product_id:'p2',qty:99}]});ok('oos 409',r.s===409);
r=await f('POST','/api/public/shops/'+BID+'/orders',{items:[{product_id:'zz',qty:1}]});ok('bad item 400',r.s===400);
r=await f('GET','/api/businesses/'+BID,null,T);ok('stock deducted & order stored',r.j.business.products[0].stock===7&&r.j.business.orders.length===1,r.j.business.products);
// stale save keeps online order
r=await f('PUT','/api/businesses/'+BID,{products:prods,orders:[]},T);ok('stale save keeps order + subtracts stock',r.j.business.orders.length===1&&r.j.business.products[0].stock===7,{o:r.j.business.orders.length,s:r.j.business.products[0].stock});
// cross-tenant
r=await f('POST','/api/register',{email:'own2@test.com',password:'password2'});const T2=r.j.token;
r=await f('GET','/api/businesses/'+BID,null,T2);ok('other owner forbidden',r.s===403);
r=await f('GET','/api/businesses',null,T2);ok('other owner list empty',r.j.businesses.length===0);
r=await f('DELETE','/api/businesses/'+BID,null,T2);ok('other owner cannot delete',r.s===403);
r=await f('GET','/api/admin/overview',null,T);ok('owner no admin overview',r.s===403);
// plan request
r=await f('POST','/api/businesses/'+BID+'/plan-request',{plan:'PRO',receipt:'QWE123',phone:'0700'},T);ok('plan request',r.s===200&&r.j.pendingPlan,r);
r=await f('POST','/api/businesses/'+BID+'/plan-request',{plan:'FREE'},T);ok('plan request FREE rejected',r.s===400);
r=await f('GET','/api/admin/alerts',null,A);ok('admin alert created',r.j.alerts.some(a=>a.type==='plan_payment'));
r=await f('PUT','/api/businesses/'+BID,{plan:'PRO'},A);ok('admin sets plan',r.s===200&&r.j.business.plan==='PRO'&&r.j.business.planReceipt==='QWE123'&&!r.j.business.pendingPlan,r.j);
r=await f('PUT','/api/businesses/'+BID,{workers:[{id:'w1'},{id:'w2'},{id:'w3'}]},T);ok('PRO workers ok',r.j.business.workers.length>=3,r.j.business.workers);
r=await f('POST','/api/businesses',{name:'Shop B'},T);ok('PRO allows 2nd biz',r.s===201,r);
// admin
r=await f('GET','/api/admin/overview',null,A);ok('admin overview',r.s===200&&r.j.totals.clients===2&&r.j.totals.businesses===2,r.j.totals);
r=await f('GET','/api/admin/platform-stats',null,A);ok('platform stats MRR',r.s===200&&r.j.totals.mrr===1500,r.j.totals);
r=await f('PUT','/api/admin/plans',{plans:{PRO:{price:1600}}},A);ok('edit plans',r.s===200&&r.j.plans.PRO.price===1600,r.j.plans?.PRO);
r=await f('PUT','/api/admin/platform',{company:'MBH',mpesaTill:'123'},A);ok('edit platform',r.j.platform.company==='MBH');
r=await f('POST','/api/admin/notices',{title:'Hi',body:'Update'},A);ok('publish notice',r.s===201);const NID=r.j.notice.id;
r=await f('GET','/api/notices',null,T);ok('client sees notice',r.j.notices.length===1&&r.j.platformUpdate?.title==='Hi');
r=await f('DELETE','/api/admin/notices',{id:NID},A);ok('delete notice',r.s===200);
// support
r=await f('POST','/api/support/tickets',{subject:'Help',body:'pls',businessId:BID},T);ok('ticket create',r.s===201);const TID=r.j.ticket.id;
r=await f('GET','/api/support/tickets',null,T2);ok('ticket isolation',r.j.tickets.length===0);
r=await f('POST','/api/support/tickets/reply',{ticketId:TID,body:'done',status:'resolved'},A);ok('admin reply',r.s===200&&r.j.ticket.status==='resolved');
r=await f('GET','/api/support/tickets',null,A);ok('admin sees tickets',r.j.tickets.length===1);
// pin lock
r=await f('POST','/api/admin/pin-lock',{businessId:BID,fails:3},T);ok('pin lock',r.s===200&&r.j.business.pinLocked);
r=await f('POST','/api/admin/pin-unlock',{businessId:BID,newPin:'1234'},T);ok('owner cannot unlock',r.s===403);
r=await f('POST','/api/admin/pin-unlock',{businessId:BID,newPin:'1234'},A);ok('admin unlock',r.s===200&&!r.j.business.pinLocked&&r.j.business.salesPin==='1234');
// backup
r=await f('POST','/api/businesses/'+BID+'/backup',{},T);ok('business backup',r.s===200&&r.j.file,r);
r=await f('GET','/api/backups/mine',null,T);ok('list backups',r.j.files.length>=1,r);
r=await f('GET','/api/admin/backup',null,A);ok('admin backup',r.s===200&&r.j.data.users.length===3&&r.j.data.businesses.length===2,r.j.data&&r.j.data.users.length);
r=await f('GET','/api/admin/audit',null,A);ok('audit endpoint',r.s===200);
// forgot/reset
r=await f('POST','/api/auth/forgot',{email:'own1@test.com'});ok('forgot generic no code leak',r.s===200&&!JSON.stringify({...r.j,requestId:''}).match(/\d{6}/));const RID=r.j.requestId;
r=await f('POST','/api/auth/forgot/status',{email:'own1@test.com',requestId:RID});ok('code withheld before admin approval',r.j.ready===false);
r=await f('GET','/api/admin/alerts',null,A);ok('admin sees recovery request',!!r.j.alerts.find(a=>a.type==='password_reset_request'&&a.email==='own1@test.com'));
r=await f('POST','/api/admin/recovery/approve',{email:'own1@test.com'},A);ok('admin approves',r.s===200,r);
r=await f('POST','/api/auth/forgot/status',{email:'own1@test.com',requestId:'z'.repeat(32)});ok('other browser cannot get the code',r.j.ready===false);
r=await f('POST','/api/auth/forgot/status',{email:'own1@test.com',requestId:RID});const code=r.j.code;ok('requesting browser receives code',r.j.ready===true&&/^\d{6}$/.test(code),r);
r=await f('POST','/api/auth/forgot',{email:'own1@test.com'});r=await f('POST','/api/auth/forgot/status',{email:'own1@test.com',requestId:RID});ok('second request keeps the same code',r.j.code===code);
r=await f('POST','/api/auth/reset',{email:'own1@test.com',code:'000000',password:'newpassword1'});ok('bad code',r.s===400);
r=await f('POST','/api/auth/reset',{email:'own1@test.com',code,password:'newpassword1'});ok('reset',r.s===200,r);
r=await f('GET','/api/me',null,T);ok('sessions revoked after reset',r.s===401);
r=await f('POST','/api/login',{email:'own1@test.com',password:'newpassword1'});ok('login new pw',r.s===200);const T1b=r.j.token;
r=await f('POST','/api/admin/users/reset-password',{userId:U,password:'adminset123'},A);ok('admin reset pw',r.s===200);
r=await f('POST','/api/logout',null,T1b);ok('logout',r.s===200);r=await f('GET','/api/me',null,T1b);ok('logout kills session',r.s===401);
// audit log: synced with the business (offline entries), admin cannot see invoice numbers / prices
{
  r=await f('POST','/api/register',{email:'audit1@test.com',password:'password1'});const TA=r.j.token,UA=r.j.user.id;
  r=await f('POST','/api/businesses',{name:'Audit Shop'},TA);const AB=r.j.business.id;
  await f('PUT','/api/businesses/'+AB,{orders:[{id:'ao1',number:'INV-0001',date:'2026-11-10',items:[{name:'x',qty:1,price:7777}],total:7777,status:'PAID',payMethod:'Cash',source:'pos'}]},TA);
  const t0=Date.now();
  const devA=[{id:'aud-a-0001',at:new Date(t0-3000).toISOString(),action:'refund',detail:'INV-0001',ref:'INV-0001',user:'audit1@test.com',role:'owner',offline:true}];
  const devB=[{id:'aud-b-0001',at:new Date(t0-2000).toISOString(),action:'shift_open',detail:'Jane',user:'Jane',role:'worker',offline:true}];
  r=await f('PUT','/api/businesses/'+AB,{auditLogs:devA},TA);ok('audit: device A offline entries upload',r.j.business.auditLogs.length===1&&r.j.business.auditLogs[0].syncedAt,r.j);
  r=await f('PUT','/api/businesses/'+AB,{auditLogs:devB},TA);ok('audit: device B merges, does not overwrite',r.j.business.auditLogs.length===2,r.j.business.auditLogs);
  r=await f('PUT','/api/businesses/'+AB,{auditLogs:[]},TA);ok('audit: stale/old client cannot wipe entries',r.j.business.auditLogs.length===2);
  r=await f('PUT','/api/businesses/'+AB,{name:'Audit Shop 2'},TA);ok('audit: old client (no auditLogs field) keeps them',r.j.business.auditLogs.length===2);
  r=await f('GET','/api/admin/audit?businessId='+AB,null,A);const at=JSON.stringify(r.j.logs);
  ok('audit: admin sees the actions',r.j.logs.some(l=>l.action==='refund')&&r.j.logs.some(l=>l.action==='shift_open'),r.j.logs.map(l=>l.action));
  ok('audit: admin sees NO invoice numbers or prices',!/INV-0001|7777/.test(at)&&!r.j.logs.some(l=>'ref' in l||'pub' in l),at.slice(0,300));
  r=await f('GET','/api/admin/audit?q=7777',null,A);ok('audit: admin cannot search for a price',r.j.logs.length===0);
  r=await f('GET','/api/admin/audit',null,TA);ok('audit: owner cannot call admin audit',r.s===403);
  await f('DELETE','/api/admin/users',{userId:UA},A); // leave no trace for the totals checks below
}
// plan expiry: paid plans get a 30-day expiry, owners cannot change it, admin can renew
{
  const kt=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Nairobi'}).format(new Date());
  const plus=(d,n)=>{const x=new Date(d+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)};
  // billing is aligned to the 3rd: expiry = next 3rd that is after today (on the 3rd itself -> next month's 3rd)
  const third=()=>{const t=kt();let [y,m,d]=t.split('-').map(Number);if(d>=3){m++;if(m>12){m=1;y++}}return y+'-'+String(m).padStart(2,'0')+'-03'};
  r=await f('POST','/api/register',{email:'expiry1@test.com',password:'password1'});const TE=r.j.token,UE=r.j.user.id;
  r=await f('POST','/api/businesses',{name:'Expiry Shop'},TE);const EB=r.j.business.id;
  ok('expiry: new business is a trial with no plan expiry',r.j.business.trialEndsAt===plus(kt(),3)&&!r.j.business.planExpiresAt,r.j.business);
  r=await f('PUT','/api/businesses/'+EB,{plan:'PRO'},A);ok('expiry: admin activates plan -> expires on the next billing 3rd',r.j.business.planExpiresAt===third(),r.j.business.planExpiresAt);
  r=await f('PUT','/api/businesses/'+EB,{plan:'PRO'},A);ok('expiry: same plan sent again does not extend',r.j.business.planExpiresAt===third());
  r=await f('PUT','/api/businesses/'+EB,{planExpiresAt:'2099-01-01'},TE);ok('expiry: owner cannot extend own plan',(await f('GET','/api/businesses/'+EB,null,TE)).j.business.planExpiresAt===third());
  r=await f('PUT','/api/businesses/'+EB,{planExpiresAt:plus(kt(),2)},A);ok('expiry: admin can set the date',r.j.business.planExpiresAt===plus(kt(),2));
  // --- unrenewed plans: locked from the 4th, only the admin can renew ---
  r=await f('POST','/api/admin/plans/lock-expired',{},TE);ok('lock: owner cannot run the lock job',r.s===403);
  r=await f('POST','/api/admin/plans/lock-expired',{},A);ok('lock: active plan (future expiry) is NOT locked',r.s===200&&(await f('GET','/api/businesses/'+EB,null,TE)).j.business.planLocked!==true);
  r=await f('PUT','/api/businesses/'+EB,{planExpiresAt:'2020-01-03'},A);ok('lock: admin sets an expired date',r.s===200);
  r=await f('GET','/api/public/shops/'+EB);ok('lock: expired plan hides the public shop at once',r.s===404);
  r=await f('POST','/api/admin/plans/lock-expired',{},A);ok('lock: job locks the unrenewed client',r.s===200&&r.j.locked>=1,r.j);
  r=await f('GET','/api/businesses/'+EB,null,TE);ok('lock: owner sees planLocked + keeps all data',r.s===200&&r.j.business.planLocked===true&&r.j.business.name==='Expiry Shop',r.j.business&&r.j.business.planLocked);
  r=await f('PUT','/api/businesses/'+EB,{planLocked:false,planExpiresAt:'2099-01-01',plan:'ENTERPRISE'},TE);r=await f('GET','/api/businesses/'+EB,null,TE);
  ok('lock: owner cannot unlock, extend or change plan',r.j.business.planLocked===true&&r.j.business.planExpiresAt==='2020-01-03'&&r.j.business.plan==='PRO',r.j.business);
  r=await f('POST','/api/businesses/'+EB+'/plan-request',{plan:'PRO',receipt:'PAY999',phone:'0700'},TE);ok('lock: locked owner can still submit a payment',r.s===200&&r.j.pendingPlan);
  r=await f('GET','/api/businesses/'+EB,null,TE);ok('lock: submitting payment does not renew',r.j.business.planLocked===true&&r.j.business.planExpiresAt==='2020-01-03');
  r=await f('PUT','/api/businesses/'+EB,{plan:'PRO'},A);ok('lock: admin confirms payment -> renewed + unlocked',r.s===200&&r.j.business.planLocked===false&&r.j.business.planExpiresAt===third()&&!r.j.business.pendingPlan,r.j.business);
  r=await f('GET','/api/public/shops/'+EB);ok('lock: shop is visible again after renewal',r.s===200);
  await f('DELETE','/api/admin/users',{userId:UE},A);
}
// misc
r=await f('GET','/api/nope');ok('unknown api 404',r.s===404);
let x=await fetch(B+'/nope.js');ok('unknown asset 404',x.status===404);x=await fetch(B+'/some/route');ok('SPA fallback',x.status===200);
x=await fetch(B+'/..%2f..%2fetc/passwd');ok('traversal blocked',x.status!==200||!(await x.text()).includes('root:'));
x=await fetch(B+'/%2e%2e/server.js');ok('traversal server.js blocked',!(await x.text()).includes('createServer'));
r=await f('DELETE','/api/admin/users',{userId:U},A);ok('admin delete user cascade',r.s===200);
r=await f('GET','/api/admin/overview',null,A);ok('after delete',r.j.totals.clients===1&&r.j.totals.businesses===0,r.j.totals);
// rate limit on login
let last;for(let i=0;i<9;i++)last=await f('POST','/api/login',{email:'zz@test.com',password:'wrongwrong'});ok('login lockout',last.s===429,last);
console.log(`\n${pass} passed, ${fail} failed`);})();
