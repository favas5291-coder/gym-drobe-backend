"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {nextSend,orderEvents,view,patch,allowed,translate,publicMessage} = require("../utils/communications/policy");
const push = require("../utils/communications/push");
const {snapshot,watchInput} = require("../utils/communications/catalogue");
const now = new Date("2026-01-02T18:30:00Z");
test("no implicit topics, stale opt-in, historical sends or cross-channel subscription", () => {
  const pref = view(null);
  for (const key of ["decided","orders","payments","returns","delivery","cart","offers","stock","push"])
    assert.equal(pref[key],false);
  const skip = patch({decided:true},null,now,false);
  assert.equal(view(skip).decided,true);
  assert.equal(view(skip).orders,false);
  const p = patch({orders:true},null,now,false);
  assert.equal(allowed(p,"orders",now),true);
  assert.equal(allowed(p,"orders",+now-1),false);
  assert.equal(allowed(p,"payments",now),false);
  const revoked = patch({orders:false},p,now,false);
  assert.equal(allowed(revoked,"orders",now),false);
  for (const data of [{push:true},{language:"fr"},{orders:"yes"},{orders:1},{quietEnd:24},
    {quietStart:-1},{since:{}},{owner:"u:123"},{constructor:"x"},{decided:false}])
    assert.throws(() => patch(data,null,now,false));
});
test("quiet hours cross midnight in India and end exactly at the selected hour", () => {
  assert.equal(nextSend({},now).toISOString(),"2026-01-03T02:30:00.000Z");
  const end = new Date("2026-01-03T02:30:00Z");
  assert.equal(nextSend({},end),end);
  assert.equal(nextSend({quietStart:8,quietEnd:11},end).toISOString(),"2026-01-03T05:30:00.000Z");
  assert.equal(nextSend({quietStart:0,quietEnd:0},now),now);
});
test("order data is private and mapped only from verified records and real lifecycle stages", () => {
  const order = {_id:"123",user:"123",createdAt:now,updatedAt:now,metadata:{demo:false},status:"confirmed"};
  assert.deepEqual(orderEvents({...order,metadata:{demo:true}}),[]);
  assert.deepEqual(orderEvents({...order,guestSession:"456"}),[]);
  const [event] = orderEvents(order);
  assert.equal(orderEvents(order)[0].key,event.key);
  assert.equal(event.url,"/orders/123");
  assert.equal(event.owner,"u:123");
  assert.equal(orderEvents({...order,user:null,guestSession:"456"})[0].owner,"g:456");
  const m = publicMessage({...event,owner:"PRIVATE",source:"SECRET"},"ml");
  assert.doesNotMatch(JSON.stringify(m),/SECRET|PRIVATE/);
  assert.match(m.body,/ഓർഡർ/);
  assert.equal(translate("paid","unknown"),"Payment received.");
  const sample = (payment,other={}) => orderEvents({...order,payment,...other}).map(e => e.code);
  assert.deepEqual(sample({status:"paid"}),["confirmed"]);
  assert.deepEqual(sample({status:"paid",verifiedAt:now}),["confirmed","paid"]);
  assert.deepEqual(sample({status:"partially-paid",method:"cod-partial",advancePaidAt:now}),["confirmed","advance"]);
  assert.deepEqual(sample({status:"failed"},{status:"payment-pending"}),["failed"]);
  assert.deepEqual(sample(null,{status:"shipped",tracking:{exception:{type:"delayed"}}}),["delayed"]);
  assert.deepEqual(sample(null,{status:"cancelled",refund:{status:"refunded"}}),["cancelled","refunded"]);
  assert.deepEqual(sample(null,{status:"delivered",returnRequest:{status:"approved"}}),["approved","delivered"]);
});
test("bounded batch of 100,000 lifecycle transitions has stable keys with minimal input", () => {
  let count = 0;
  for (let i=0;i<100000;i++) {
    count += orderEvents({_id:String(i),user:String(i),metadata:{demo:false},createdAt:now,
      status:"confirmed",payment:{status:"paid",verifiedAt:now}}).length;
    if (i===999 || i===9999) assert.equal(count,(i+1)*2);
  }
  assert.equal(count,200000);
});
test("stock and price alerts use saleable units and exact combinations", () => {
  assert.throws(()=>watchInput({productId:"bad",topic:"stock",enabled:true}));
  const p = {isActive:true,sizes:["S","M"],colors:["Blue"],variants:{Blue:{S:1,M:0}},
    variantPrices:[{color:"Blue",size:"S",customerUnitAmount:69900},{color:"Blue",size:"M",customerUnitAmount:59900}]};
  assert.deepEqual(snapshot(p,{colour:"Blue"},now),{available:true,price:69900});
  assert.deepEqual(snapshot({...p,variantPrices:undefined,price:1000,discount:20},{colour:"Blue"},now),
    {available:true,price:80000});
  assert.deepEqual(snapshot(p,{colour:"Blue",size:"M"},now),{available:false,price:null});
  assert.equal(snapshot({...p,catalogueOnly:true},{},now),null);
  assert.equal(snapshot({...p,offerUntil:+now},{},now),null);
});
test("web push rejects untrusted destinations, seals each subscription, and dispatches an encrypted generic notice",async () => {
  const client = crypto.createECDH("prime256v1");
  const auth = crypto.randomBytes(16);
  const sub = {endpoint:"https://fcm.googleapis.com/fcm/send/fixture",
    keys:{auth:auth.toString("base64url"),p256dh:client.generateKeys().toString("base64url")}};
  for (const endpoint of ["http://fcm.googleapis.com/foo1234567","https://localhost/private",
    "https://fcm.googleapis.com.attacker.invalid/123456789","https://x@fcm.googleapis.com/123456789"])
    assert.throws(()=>push.validate({...sub,endpoint}));
  assert.equal(push.config({}),null);
  const cfg = push.config({GYMDROBE_WEB_PUSH:"true",GYMDROBE_PUSH_STORAGE_KEY:crypto.randomBytes(32).toString("base64url"),
    GYMDROBE_VAPID_PRIVATE:Buffer.alloc(32,2).toString("base64url")});
  const device = {owner:"u:123",encrypted:push.seal(sub,"u:123",cfg.secret)};
  assert.throws(()=>push.open({...device,owner:"u:456"},cfg.secret));
  const payload = {title:"GymDrobe",body:"You have a new update.",url:"/notifications",tag:"demo"};
  const status = await push.send(device,payload,cfg,async (url,{body,headers,redirect}) => {
    assert.equal(url,sub.endpoint);
    assert.equal(redirect,"error");
    assert.match(headers.Authorization,/^vapid t=/);
    assert.equal(headers["Content-Encoding"],"aes128gcm");
    const server = body.subarray(21,86);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"),client.getPublicKey(),server]);
    const shared = crypto.hkdfSync("sha256",client.computeSecret(server),auth,info,32);
    const key = crypto.hkdfSync("sha256",shared,body.subarray(0,16),"Content-Encoding: aes128gcm\0",16);
    const nonce = crypto.hkdfSync("sha256",shared,body.subarray(0,16),"Content-Encoding: nonce\0",12);
    const c = crypto.createDecipheriv("aes-128-gcm",key,nonce);
    c.setAuthTag(body.subarray(-16));
    const plaintext = Buffer.concat([c.update(body.subarray(86,-16)),c.final()]);
    assert.equal(plaintext.at(-1),2);
    assert.deepEqual(JSON.parse(plaintext.subarray(0,-1)),payload);
    return {status:201};
  });
  assert.equal(status,201);
});

test("Web Push only derives separated keys on the designated service and honours an explicit stop", () => {
  const env = {RENDER_SERVICE_ID:"srv-db29gvflot8c73ecndlg", REMINDER_SECRET:crypto.randomBytes(32).toString("hex")};
  const cfg = push.config(env);
  assert.equal(cfg.publicKey, push.config(env).publicKey);
  assert.notEqual(cfg.key.export({format:"jwk"}).d,cfg.secret.toString("base64url"));
  assert.notEqual(cfg.secret.toString("hex"),env.REMINDER_SECRET);
  for (const flags of [{RENDER_SERVICE_ID:"preview"}, {NODE_ENV:"test"}, {GYMDROBE_ENV:"staging"},
    {GYMDROBE_WEB_PUSH:"false"}, {GYMDROBE_WEB_PUSH:"true"}, {REMINDER_SECRET:"invalid"}])
    assert.equal(push.config({...env,...flags}),null);
});
