"use strict";
// No production URI or provider is used. A disposable loopback replica set is mandatory.
const assert=require("node:assert/strict"),crypto=require("node:crypto"),fs=require("node:fs"),path=require("node:path");
const mongoose=require("mongoose"),express=require("express"),jwt=require("jsonwebtoken");
const uri=process.env.GYMDROBE_TEST_MONGO_URI||"";
if(!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/.test(uri)||!uri.includes("replicaSet="))throw new Error("Only the isolated loopback Mongo replica-set test URI is allowed.");
process.env.MARKETPLACE_ENABLED="true";process.env.MARKETPLACE_DATA_KEY=crypto.randomBytes(32).toString("hex");process.env.JWT_SECRET=crypto.randomBytes(32).toString("hex");
const gateway=require("../helpers/marketplaceGateway.cjs")();
const S=require("../../utils/marketplace/service"),F=require("../../utils/marketplace/settlement"),Media=require("../../utils/marketplace/media"),D=S.D,M=S.M;
const User=require("../../models/User"),Supplier=require("../../models/Supplier"),Product=require("../../models/Product"),Order=require("../../models/Order");
const fixture=require("../fixtures/marketplace-data.cjs");
const results=[];let server,base,admin,alice,bob,aid,bid,listing,product,order,payout,checkoutOrder;
const pass=async(name,fn)=>{await fn();results.push({name,passed:true});console.log("PASS",name);};
const token=user=>jwt.sign({userId:String(user._id),authVersion:user.authVersion||0},process.env.JWT_SECRET,{expiresIn:"1h"});
async function request(route,{actor,method="GET",body}={}){const r=await fetch(base+route,{method,headers:{...(actor?{Authorization:"Bearer "+token(actor)}:{}),...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});assert.equal(r.headers.get("cache-control"),"no-store");const data=await r.json();return {status:r.status,...data};}
async function publish(actor,name,prices=fixture.prices){const made=await S.saveDraft(actor,null,{draft:{...fixture.draft,name}});let l=made.listing;l=(await S.submit(actor,l.id,{revision:l.revision})).listing;l=(await S.review(admin,l.id,{revision:l.revision,decision:"published",reason:"Synthetic content, pricing and rights reviewed for test only.",prices})).listing;return l;}
async function createOrder(items,method="razorpay",collected=true,priceOverrides={}){const products=[];for(const row of items)products.push(await Product.findById(row.product).select("+marketplaceCommercial +marketplaceAccount +marketplaceListing"));const subtotal=items.reduce((sum,r)=>sum+r.price*r.quantity,0),pricing={subtotal,kitDiscount:0,couponDiscount:0,totalAfterCoupon:subtotal,shipping:0,finalTotal:subtotal,currency:"INR",...priceOverrides};const snapshots=await F.snapshotItems(items,products,pricing);
 return S.transaction(async session=>{const[o]=await Order.create([{orderNumber:"GD-MARKET-FIX-"+crypto.randomBytes(5).toString("hex"),user:alice._id,checkoutToken:crypto.randomUUID(),items:snapshots,pricing,customer:{name:"Fixture Customer",email:"customer@example.test",phone:"9876543210"},shippingAddress:fixture.shippingAddress,status:"confirmed",paymentMethod:method,payment:{method,gateway:"razorpay",status:collected?"paid":"partially-paid",totalAmount:pricing.finalTotal,amountPaid:collected?pricing.finalTotal:pricing.finalTotal/10,grossCollected:collected?pricing.finalTotal:pricing.finalTotal/10,amountDue:collected?0:pricing.finalTotal*.9,amountsReconciled:true,balanceStatus:collected?"not-applicable":"pending"}}],{session});return o;});
}
const purchased=(p,quantity=1)=>({product:p._id,name:p.name,brand:p.brand,slug:p.slug,sku:p.variantSkus[0]?.sku||"",image:p.image,originalPrice:600,price:550,discount:0,quantity,selectedSize:"M",selectedColor:"Black",returnsEligible:"yes",returnPolicy:fixture.draft.returnConditions,returnConditions:fixture.draft.returnConditions,returnWindowDays:7,returnRequestTypes:["return","exchange"]});
async function deliver(o){await Order.collection.updateOne({_id:o._id},{$set:{status:"delivered","delivery.deliveredAt":new Date(Date.now()-8*86400000),"payment.amountDue":0}});await M.Fulfilment.updateMany({order:o._id},{$set:{status:"delivered",deliveredAt:new Date(Date.now()-8*86400000)}});}
async function run(){
 const dbName="gymdrobe_fixture_marketplace_"+crypto.randomBytes(8).toString("hex");
 await mongoose.connect(uri,{dbName,serverSelectionTimeoutMS:10000});await pass("marketplace models do not create collections or indexes before explicit initialization",async()=>{const existing=new Set((await mongoose.connection.db.listCollections({},{nameOnly:true}).toArray()).map(r=>r.name));for(const model of Object.values(M))assert.equal(existing.has(model.collection.name),false,model.modelName);});await Promise.all([User,Supplier,Product,Order,...Object.values(M)].map(m=>m.createIndexes()));await M.Quota.create({_id:"global",bytes:0});
 admin=await User.create({name:"Fixture Administrator",email:"admin@example.test",password:"Fixture-Admin-Only-123",role:"admin"});
 process.env.RAZORPAY_WEBHOOK_SECRET=crypto.randomBytes(32).toString("hex");
 const app=express();app.use("/api/payment-webhooks",express.raw({type:"application/json"}),require("../../routes/paymentWebhookRoutes"));app.use(express.json({limit:"1mb"}));app.use("/api/marketplace",require("../../routes/marketplaceRoutes").createMarketplaceRouter());app.use("/api/products",require("../../routes/productRoutes"));app.use("/api/auth",require("../../routes/authRoutes"));app.use("/api/payments",require("../../routes/paymentRoutes"));app.use("/api/orders",require("../../routes/orderRoutes"));
 server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));base=`http://127.0.0.1:${server.address().port}/api/marketplace`;
 await pass("admin creates supplier; invitation is hashed and no account password is set by admin",async()=>{const r=await request("/admin/suppliers",{actor:admin,method:"POST",body:{email:"alice@example.test",business:fixture.business("Fixture Supplier A"),terms:fixture.terms,notes:"Admin-private sourcing note"}});assert.equal(r.status,200,JSON.stringify(r));aid=r.account.id;const stored=await M.Account.findById(aid).select("+invitation +notes");assert.equal(stored.invitation.hash,D.digest(r.invitationCode));assert.ok(!JSON.stringify(stored.invitation).includes(r.invitationCode));listing={invitationCode:r.invitationCode,termsDigest:r.account.termsDigest};});
 await pass("supplier activation requires exact terms, sets own hashed password and consumes invitation once",async()=>{const bad=await request("/activate",{method:"POST",body:{code:listing.invitationCode,password:"Fixture-Supplier-A-123",name:"Fixture Supplier A",acceptTerms:true,termsDigest:"0".repeat(64)}});assert.equal(bad.status,409);const activated=await request("/activate",{method:"POST",body:{code:listing.invitationCode,password:"Fixture-Supplier-A-123",name:"Fixture Supplier A",acceptTerms:true,termsDigest:listing.termsDigest}});assert.equal(activated.status,200,JSON.stringify(activated));alice=await User.findById(activated.user.id);const secret=await User.findById(alice._id).select("+password");assert.notEqual(secret.password,"Fixture-Supplier-A-123");assert.ok(await secret.comparePassword("Fixture-Supplier-A-123"));const replay=await request("/activate",{method:"POST",body:{code:listing.invitationCode}});assert.equal(replay.status,409);});
 await pass("supplier session uses existing JWT auth/me restoration without changing customer Google routes",async()=>{const login=await request("/session",{method:"POST",body:{email:"alice@example.test",password:"Fixture-Supplier-A-123"}});assert.equal(login.status,200);const me=await fetch(base.replace("/marketplace","/auth/me"),{headers:{Authorization:"Bearer "+login.token}});assert.equal(me.status,200);assert.equal((await me.json()).user.id,String(alice._id));const wrong=await request("/session",{method:"POST",body:{email:"alice@example.test",password:"incorrect"}});assert.equal(wrong.status,401);});
 let a=await M.Account.findById(aid);await S.setStatus(admin,aid,{revision:a.__v,status:"active",reason:"Synthetic supplier identity, terms and fulfilment verified."});
 const invite=await S.createAccount(admin,{email:"bob@example.test",business:fixture.business("Fixture Supplier B"),terms:fixture.terms});bid=invite.account.id;const activated=await S.activate(null,{code:invite.invitationCode,name:"Fixture Supplier B",password:"Fixture-Supplier-B-123",acceptTerms:true,termsDigest:invite.account.termsDigest});bob=await User.findById(activated.user.id);a=await M.Account.findById(bid);await S.setStatus(admin,bid,{revision:a.__v,status:"active",reason:"Synthetic second supplier approved."});
 await pass("supplier A cannot enumerate or edit supplier B and cannot access admin pricing",async()=>{assert.equal((await request("/admin/suppliers",{actor:alice})).status,403);assert.equal((await request("/overview?supplier="+bid,{actor:alice})).status,404);const me=await request("/me",{actor:alice});assert.equal(me.account.id,aid);assert.ok(!JSON.stringify(me).includes("Admin-private"));});
 await pass("editor keys require authentication, stay private and are isolated per account",async()=>{
  const url=base.replace("/marketplace","/auth/draft-key");
  assert.equal((await fetch(url)).status,401);
  const read=async user=>{
    const response=await fetch(url,{headers:{Authorization:"Bearer "+token(user)}});
    assert.equal(response.status,200);assert.match(response.headers.get("cache-control"),/no-store/);
    return (await response.json()).key;
  };
  const [first,second,other]=await Promise.all([read(alice),read(alice),read(bob)]);
  assert.equal(Buffer.from(first,"base64").length,32);assert.equal(first,second);assert.notEqual(first,other);
 });
 await pass("guest address keys belong to a single unexpired grant and cannot start a transaction",async()=>{
  const origin=base.replace("/marketplace","/payments");
  const create=async()=> (await (await fetch(origin+"/guest-session",{method:"POST"})).json()).guestToken;
  const read=token=>fetch(origin+"/guest-draft-key",{headers:token?{"X-GymDrobe-Guest":token}:{}});
  const [one,two]=await Promise.all([create(),create()]);
  assert.equal((await read(null)).status,401);
  const [a,b,c]=await Promise.all([one,one,two].map(async key=>{const r=await read(key);assert.equal(r.status,200);assert.match(r.headers.get("cache-control"),/no-store/);return r.json();}));
  assert.equal(a.key,b.key);assert.notEqual(a.owner,c.owner);assert.notEqual(a.key,c.key);assert.equal(Buffer.from(a.key,"base64").length,32);
  await require("../../models/GuestCheckoutSession").updateOne({_id:a.owner},{$set:{expiresAt:new Date(0)}});
  assert.equal((await read(one)).status,401);
  assert.equal(await Order.countDocuments(),0);
 });
 await pass("restored supplier create returns the same listing and rejects a changed retry",async()=>{
  const requestId=crypto.randomUUID(),body={requestId,draft:fixture.draft};
  const first=await S.saveDraft(alice,null,body);
  const again=await S.saveDraft(alice,null,body);
  assert.equal(first.listing.id,again.listing.id);
  await assert.rejects(S.saveDraft(alice,null,{...body,draft:{...fixture.draft,name:"A different draft"}}),{status:409});
 });
 await pass("concurrent admin product retries commit one product",async()=>{
  const url=base.replace("/marketplace","/products"),key=crypto.randomUUID();
  const body={name:"Recovery shaker",category:"Accessories",brand:"Fixture",price:499,stock:12,isActive:false,codAdvancePaise:9900};
  const write=data=>fetch(url,{method:"POST",headers:{Authorization:"Bearer "+token(admin),"Content-Type":"application/json","Idempotency-Key":key},body:JSON.stringify(data)});
  const results=await Promise.all([write(body),write(body)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
  const [first,second]=await Promise.all(results.map(r=>r.json()));
  assert.equal(first.product.id,second.product.id);assert.equal(first.product.creationDigest,undefined);
  assert.equal((await write({...body,name:"Changed retry"})).status,409);
  const adminRead=async()=>(await (await fetch(url+"/admin/"+first.product.id,{headers:{Authorization:"Bearer "+token(admin)}})).json()).product;
  assert.equal((await adminRead()).codAdvancePaise,9900);
  const updatedAt=first.product.updatedAt;
  assert.ok(updatedAt);
  const edit=payload=>fetch(url+"/"+first.product.id,{method:"PUT",headers:{Authorization:"Bearer "+token(admin),"Content-Type":"application/json"},body:JSON.stringify(payload)});
  assert.equal((await edit({price:525,codAdvancePaise:11900,expectedUpdatedAt:updatedAt})).status,200);
  assert.equal((await edit({price:1,expectedUpdatedAt:updatedAt})).status,409);
  assert.equal((await adminRead()).codAdvancePaise,11900);
  assert.equal((await Product.findById(first.product.id)).price,525);
  await Product.deleteOne({_id:first.product.id});
 });
 await pass("bounded catalogue pages contain every public product once and honor current stock",async()=>{
  const ids=Array.from({length:64},()=>new mongoose.Types.ObjectId());
  const docs=ids.map((_id,i)=>({_id,name:"Catalogue fixture "+i,slug:"page-"+i,sku:"PAGE-"+i,price:400+i,stock:6,isActive:true}));
  docs[0].purchaseCost=25;
  docs[0].creationDigest="private fixture digest";
  await Product.collection.insertMany(docs);
  const Review=require("../../models/Review");
  const reviews=[{user:alice._id,rating:4,createdAt:new Date(1)},{user:bob._id,rating:5,createdAt:new Date(2)}];
  await Review.collection.insertMany(reviews.map(row=>({...row,product:ids[0],name:"Fixture",comment:"Fixture review only",verified:true})));
  try {
   const url=base.replace("/marketplace","/products");
   const read=async path=>{
    const response=await fetch(url+path);
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"no-store");
    return response.json();
   };
   const first=await read("?view=page&limit=8");
   assert.equal(first.products.length,8);
   const reviewed=first.products[0];
   assert.deepEqual(reviewed.reviews.map(row=>row.rating),[5,4]);
   assert.equal(reviewed.rating,4.5);
   assert.equal(reviewed.reviewCount,2);
   assert.equal(reviewed.purchaseCost,undefined);
   assert.equal(reviewed.creationDigest,undefined);
   assert.deepEqual(first.products[1].reviews,[]);
   assert.deepEqual((await read("")).products.find(p=>p.id===reviewed.id),reviewed);
   // Detail GET retains product defaults for legacy rows, with identical review contracts.
   const detail=(await read("/"+reviewed.id)).product;
   assert.deepEqual(detail.reviews,reviewed.reviews);
   assert.equal(detail.rating,reviewed.rating);
   let page=first,seen=first.products.map(p=>p.id);
   while(page.nextCursor) {
    assert.ok(seen.length<=64);
    page=await read("?view=page&limit=40&after="+page.nextCursor);
    seen.push(...page.products.map(p=>p.id));
   }
   assert.deepEqual(seen,ids.map(String));
   await Product.collection.updateOne({_id:ids[0]},{$set:{stock:0}});
   assert.equal((await read("?view=page&limit=8")).products[0].stock,0);
   const measures=[];
   for(const pageSize of [null,8]) {
    const elapsed=[];
    for(let i=0;i<7;i++){
     const start=performance.now();
     await read(pageSize?"?view=page&limit=8":"");
     elapsed.push(performance.now()-start);
    }
    const query=Product.find({isActive:true});
    if(pageSize)query.sort({_id:1}).limit(pageSize+1);
    const plan=(await query.explain("executionStats")).executionStats;
    measures.push({pageSize,medianHttpMs:+elapsed.sort((a,b)=>a-b)[3].toFixed(2),documentsExamined:plan.totalDocsExamined,keysExamined:plan.totalKeysExamined,dbMs:plan.executionTimeMillis});
   }
   console.log("CATALOGUE_FIXTURE_MEASUREMENTS",JSON.stringify(measures));
  } finally {await Review.collection.deleteMany({product:ids[0]});await Product.collection.deleteMany({_id:{$in:ids}});}
 });
 await pass("supplier draft/submission stays private until explicit admin approval and publication",async()=>{const r=await S.saveDraft(alice,null,{draft:fixture.draft});assert.equal(await Product.countDocuments({isActive:true}),0);const submitted=await S.submit(alice,r.listing.id,{revision:r.listing.revision});const denied=await request(`/admin/listings/${r.listing.id}/review`,{actor:alice,method:"POST",body:{revision:submitted.listing.revision,decision:"published",prices:fixture.prices,reason:"Not allowed"}});assert.equal(denied.status,403);listing=(await S.review(admin,r.listing.id,{revision:submitted.listing.revision,decision:"published",prices:fixture.prices,reason:"Synthetic supplier amount500, customer550, tax0 fixture reviewed."})).listing;product=await Product.findById(listing.productId).select("+marketplaceAccount +marketplaceCommercial +marketplaceListing");assert.equal(product.variantPrices[0].customerUnitAmount,55000);assert.equal(product.marketplaceCommercial.variants[0].supplierUnitAmount,50000);});
 await pass("customer catalogue and model serialization exclude supplier commercial and bank data",async()=>{const r=await fetch(base.replace("/marketplace",`/products/${product._id}`));assert.equal(r.status,200);const text=await r.text();for(const privateKey of ["supplierUnitAmount","marketplaceCommercial","termsDigest","supplierPromotionMaximumPaise","accountNumber"])assert.ok(!text.includes(privateKey),privateKey);assert.ok(!JSON.stringify(product).includes("supplierUnitAmount"));});
 await pass("supplier cannot alter customer selling price, review others or overwrite live content through drafts",async()=>{const r=await request(`/listings/${listing.id}`,{actor:bob});assert.equal(r.status,404);const changed=await S.saveDraft(alice,listing.id,{revision:listing.revision,draft:{...fixture.draft,name:"Proposed identity change",variants:[{...fixture.draft.variants[0],supplierUnitAmount:51000}]}});assert.equal((await Product.findById(product._id)).name,fixture.draft.name);assert.equal((await Product.findById(product._id).select("+marketplaceCommercial")).marketplaceCommercial.variants[0].supplierUnitAmount,50000);listing=changed.listing;});
 await pass("routine stock changes preserve prices and ownership without reapproval",async()=>{const r=await S.updateStock(alice,listing.id,{revision:listing.revision,stockDigest:(await S.hydratedListing(await M.Listing.findById(listing.id))).stockDigest,variants:[{size:"M",color:"Black",stock:8}]});listing=r.listing;const p=await Product.findById(product._id);assert.equal(p.variants.Black.M,8);assert.equal(p.variantPrices[0].customerUnitAmount,55000);});
 await pass("server decodes uploads, keeps drafts private and rejects another supplier's media references",async()=>{
  const sharp=require("sharp"),buffer=await sharp({create:{width:64,height:64,channels:3,background:{r:40,g:70,b:50}}}).jpeg().toBuffer();const uploaded=await Media.upload(alice,{kind:"product",mime:"image/jpeg",base64:buffer.toString("base64")});assert.equal((await request("/media/"+uploaded.media.id)).status,404);assert.equal((await request("/media/"+uploaded.media.id,{actor:bob})).status,404);assert.equal((await Media.get(alice,uploaded.media.id)).mime,"image/webp");await assert.rejects(S.saveDraft(bob,null,{draft:{...fixture.draft,images:[uploaded.media.url]}}),{status:403});await assert.rejects(Media.upload(alice,{kind:"product",mime:"image/png",base64:buffer.toString("base64")}),{status:415});await assert.rejects(Media.upload(alice,{kind:"product",mime:"image/jpeg",base64:Buffer.from("not an image").toString("base64")}),{status:415});await Media.remove(alice,uploaded.media.id);assert.equal(await M.Media.countDocuments({_id:uploaded.media.id}),0);
 });
 await pass("photo and proof uploads survive interrupted transfer and lost acknowledgement with one media record",async()=>{
  const exercise=require("./upload-replay.cjs");
  await exercise({base,server,user:alice,token,fixture,kind:"product"});
  await exercise({base,server,user:admin,token,fixture,kind:"payout-proof"});
 });
 await pass("stale stock pages cannot overwrite a sale and a reviewed edit preserves live stock",async()=>{
  const before=await S.hydratedListing(await M.Listing.findById(listing.id));await Product.updateOne({_id:product._id},{$set:{"variants.Black.M":7,stock:7}});await assert.rejects(S.updateStock(alice,listing.id,{revision:listing.revision,stockDigest:before.stockDigest,variants:[{size:"M",color:"Black",stock:8}]}),{code:"MARKETPLACE_STOCK_CHANGED"});listing=(await S.saveDraft(alice,listing.id,{revision:listing.revision,draft:fixture.draft})).listing;const submitted=await S.submit(alice,listing.id,{revision:listing.revision});const approved=await S.review(admin,listing.id,{revision:submitted.listing.revision,decision:"approved",prices:fixture.prices,reason:"Synthetic separate approval keeps existing live content and stock."});assert.equal((await Product.findById(product._id)).name,fixture.draft.name);assert.equal((await Product.findById(product._id)).variants.Black.M,7);const published=await S.review(admin,listing.id,{revision:approved.listing.revision,decision:"published",prices:fixture.prices,reason:"Synthetic republish must preserve actual sales stock."});listing=published.listing;assert.equal((await Product.findById(product._id)).variants.Black.M,7);
 });
 await pass("mixed supplier order creates separate private groups and immutable ₹500/₹550 earnings",async()=>{const b=await publish(bob,"Fixture second supplier shirt");const pb=await Product.findById(b.productId);order=await createOrder([purchased(product,2),purchased(pb,1)]);assert.equal(await M.Fulfilment.countDocuments({order:order._id}),2);assert.equal(await M.Entitlement.countDocuments({order:order._id}),2);const e=await M.Entitlement.findOne({order:order._id,supplier:aid});assert.equal(e.snapshot.supplierUnitAmount,50000);assert.equal(e.snapshot.markupBeforeExpensesPaise,10000);const raw=await Order.findById(order._id).select("+items.marketplace");assert.ok(raw.items[0].marketplace);assert.ok(!JSON.stringify(raw).includes("supplierUnitAmount"));});
 await pass("actual checkout HTTP prices the catalogue, confirms a simulated captured payment and reserves stock once",async()=>{
  const checkout={checkoutToken:crypto.randomUUID(),paymentMethod:"razorpay",deliveryMethod:"standard",shippingAddress:fixture.shippingAddress,items:[{id:String(product._id),quantity:1,selectedSize:"M",selectedColor:"Black",price:1}]};
  const post=async(route,body)=>{const res=await fetch(base.replace("/marketplace","/payments")+route,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token(alice)},body:JSON.stringify(body)});return {status:res.status,data:await res.json()};};
  const quote=await post("/checkout/quote",checkout);assert.equal(quote.status,200,JSON.stringify(quote));assert.equal(quote.data.quote.items[0].price,550);checkout.expectedTotal=quote.data.quote.pricing.finalTotal;
  const started=await post("/razorpay/order",checkout);assert.equal(started.status,200,JSON.stringify(started));const gatewayId=started.data.razorpayOrder?.id||started.data.razorpay?.orderId||started.data.razorpayOrderId||started.data.order_id;assert.ok(gatewayId,JSON.stringify(started.data));checkoutOrder=await Order.findOne({checkoutToken:checkout.checkoutToken});assert.ok(!(await F.supplierOrders(alice)).orders.some(row=>row.orderId===String(checkoutOrder._id)));const proof={...gateway.capture(gatewayId),checkoutToken:checkout.checkoutToken};const verified=await post("/razorpay/verify",proof);assert.equal(verified.status,200,JSON.stringify(verified));const count=await M.Entitlement.countDocuments();const again=await post("/razorpay/verify",proof);assert.equal(again.status,200,JSON.stringify(again));assert.equal(await M.Entitlement.countDocuments(),count);assert.equal((await Product.findById(product._id)).variants.Black.M,6);
 });
 await pass("actual supplier shipment API accepts preparation/tracking and reserves delivery confirmation for admin",async()=>{
  let g=await M.Fulfilment.findOne({order:checkoutOrder._id});for(const status of ["accepted","preparing","shipped"]){const r=await request(`/shipments/${g._id}`,{actor:alice,method:"PATCH",body:{revision:g.__v,status,...(status==='shipped'?{carrier:"Fixture Courier",trackingNumber:"FIX-API-TRACK-001",trackingUrl:"https://tracking.example.test/FIX-API-TRACK-001"}:{}),reason:"Synthetic fulfilment transition, no shipment booked."}});assert.equal(r.status,200,JSON.stringify(r));g=await M.Fulfilment.findById(g._id);}const denied=await request(`/shipments/${g._id}`,{actor:alice,method:"PATCH",body:{revision:g.__v,status:"delivered",reason:"Not authorized to confirm delivery."}});assert.equal(denied.status,409);assert.match(denied.message,/transition is not permitted/);const delivered=await request(`/shipments/${g._id}`,{actor:admin,method:"PATCH",body:{revision:g.__v,status:"delivered",reason:"Synthetic delivered receipt verified by admin."}});assert.equal(delivered.status,200,JSON.stringify(delivered));const o=await Order.findById(checkoutOrder._id);assert.equal(o.status,"delivered");assert.equal(o.supplierShipments[0].trackingNumber,"FIX-API-TRACK-001");const supplierView=(await F.supplierOrders(alice)).orders.find(row=>row.orderId===String(checkoutOrder._id));assert.equal(supplierView.shippingAddress,null);assert.ok(!Object.hasOwn(supplierView,"balanceDuePaise"));const adminView=(await F.supplierOrders(admin,aid)).orders.find(row=>row.orderId===String(checkoutOrder._id));assert.ok(adminView.shippingAddress.fullName);assert.equal(adminView.balanceDuePaise,0);
 });
 await pass("supplier order view contains only own items and necessary fulfilment address",async()=>{const own=await F.supplierOrders(alice);const mixed=own.orders.find(row=>row.orderId===String(order._id));assert.equal(mixed.items.length,1);assert.equal(mixed.items[0].quantity,2);assert.ok(!Object.hasOwn(mixed,"balanceDuePaise"));assert.ok(!Object.hasOwn(mixed,"paymentMethod"));assert.ok(!JSON.stringify(own).includes("Fixture second supplier shirt"));const other=await request(`/shipments/${(await M.Fulfilment.findOne({order:order._id,supplier:bid}))._id}`,{actor:alice,method:"PATCH",body:{revision:0,status:"accepted"}});assert.equal(other.status,404);});
 await pass("COD advance remains pending after delivery until collection is authoritative",async()=>{const cod=await createOrder([purchased(product)],"cod-partial",false);await deliver(cod);const e=await F.earnings(alice);const row=e.earnings.find(e=>e.orderId===String(cod._id));assert.equal(row.eligibleAmount,0);assert.equal(row.pendingAmount,50000);});
 await pass("bank changes require reauthentication, encrypt details and invalidate verification",async()=>{await assert.rejects(S.savePayment(alice,{details:{accountHolder:"Fixture Supplier",accountNumber:"12345678901",ifsc:"SBIN0001234"}}),{code:"MARKETPLACE_REAUTH_REQUIRED"});const r=await S.savePayment(alice,{currentPassword:"Fixture-Supplier-A-123",details:{accountHolder:"Fixture Supplier",accountNumber:"12345678901",ifsc:"SBIN0001234"}});assert.equal(r.destination.status,"pending");assert.ok(!JSON.stringify(r).includes("12345678901"));const stored=await M.Destination.findById(r.destination.id).select("+encrypted");assert.ok(!JSON.stringify(stored.encrypted).includes("12345678901"));await S.verifyPayment(admin,r.destination.id,{revision:stored.__v,status:"verified",reason:"Synthetic bank destination verified offline for this test."});});
 await pass("delivery/full collection/purchased return window produce eligible amount exactly once",async()=>{await deliver(order);const first=await F.earnings(alice),count=await M.Ledger.countDocuments();const second=await F.earnings(alice);assert.equal(first.balance.available,100000);assert.equal(second.balance.available,100000);assert.equal(await M.Ledger.countDocuments(),count);});
 await pass("simultaneous payout reservations cannot select the same earnings twice",async()=>{const e=(await F.earnings(alice)).earnings.find(e=>e.orderId===String(order._id));const dest=await S.getPayment(admin,aid);const body={requestKey:crypto.randomUUID(),earningIds:[e.id],destinationId:dest.destination.id};const results=await Promise.allSettled([F.reservePayout(admin,aid,body),F.reservePayout(admin,aid,{...body,requestKey:crypto.randomUUID()})]);assert.equal(results.filter(r=>r.status==="fulfilled").length,1);payout=results.find(r=>r.status==="fulfilled").value.payout;assert.equal((await F.earnings(alice)).balance.reserved,100000);const repeated=await F.reservePayout(admin,aid,{...body,requestKey:(await M.Payout.findById(payout.id)).requestKey});assert.equal(repeated.payout.id,payout.id);});
 await pass("supplier cannot mark paid; admin records an external transfer idempotently without bank execution",async()=>{const body={revision:payout.revision,reference:"FIXTURE-EXTERNAL-TRANSFER-001",transferDate:new Date(Date.now()-1000).toISOString(),confirmExternalTransfer:true,reason:"Synthetic transfer record only; no actual money moved."};assert.equal((await request(`/admin/payouts/${payout.id}/record`,{actor:alice,method:"POST",body})).status,403);const done=await F.completePayout(admin,payout.id,body);assert.equal(done.payout.status,"paid");const again=await F.completePayout(admin,payout.id,body);assert.equal(again.replayed,true);assert.equal((await F.earnings(alice)).balance.paid,100000);assert.equal(await M.Ledger.countDocuments({payout:payout.id,kind:"paid"}),1);});
 await pass("partial refund after payout produces explicit recovery and does not rewrite the payout",async()=>{await Order.collection.updateOne({_id:order._id},{$set:{returnRequest:{status:"completed",type:"return",items:[{index:0,quantity:1}]},"payment.status":"partially-refunded","payment.refundedAmount":550}});const first=await F.earnings(alice);assert.equal(first.balance.recoverable,50000);assert.equal(first.balance.available,-50000);assert.equal((await M.Payout.findById(payout.id)).amount,100000);const count=await M.Ledger.countDocuments();await F.earnings(alice);assert.equal(await M.Ledger.countDocuments(),count);const statement=await F.statement(alice,payout.id);assert.ok(statement.includes("1000.00"));assert.ok(!statement.includes("12345678901"));});
 await pass("partial cancellation and separate external refund preserve other supplier items and replay safely",async()=>{
  const partial=await createOrder([purchased(product,2)]);const e=await M.Entitlement.findOne({order:partial._id});const R=require("../../utils/marketplace/resolution"),body={requestKey:crypto.randomUUID(),kind:"cancellation",quantity:1,restockQuantity:0,reason:"Synthetic customer requested one unit cancelled before dispatch."};
  const r=await R.create(admin,String(e._id),body);assert.equal(r.resolution.customerRefundPaise,55000);assert.equal(r.resolution.supplierReversalPaise,50000);assert.equal((await R.create(admin,String(e._id),body)).replayed,true);
  const before=await Order.findById(partial._id);assert.equal(before.items[0].quantity,2);assert.equal(before.marketplaceResolutions[0].quantity,1);assert.equal(before.payment.refundedAmount,0);
  const done={revision:r.resolution.revision,reference:"FIXTURE-ITEM-REFUND-001",refundedAt:new Date(Date.now()-1000).toISOString(),confirmExternalRefund:true};assert.equal((await R.recordRefund(admin,r.resolution.id,done)).resolution.status,"refunded");assert.equal((await R.recordRefund(admin,r.resolution.id,done)).replayed,true);assert.equal((await Order.findById(partial._id)).payment.amountPaid,550);await assert.rejects(R.create(admin,String(e._id),{...body,requestKey:crypto.randomUUID(),quantity:2}),/remaining/);
  await deliver(partial);const after=(await F.earnings(alice)).earnings.find(row=>row.orderId===String(partial._id));assert.equal(after.eligibleAmount,50000);assert.equal(after.resolvedQuantity,1);
 });
 await pass("future payout offsets prior recovery explicitly and cancellation restores the offset atomically",async()=>{
  const future=await createOrder([purchased(product,2)]);await deliver(future);const e=await M.Entitlement.findOne({order:future._id}),dest=await S.getPayment(admin,aid);const body={requestKey:crypto.randomUUID(),earningIds:[String(e._id)],destinationId:dest.destination.id};const reserved=await F.reservePayout(admin,aid,body);assert.equal(reserved.payout.amount,50000);assert.equal(reserved.payout.adjustments.reduce((n,r)=>n+r.amount,0),50000);assert.equal((await F.earnings(alice)).balance.recoverable,0);const statement=await F.statement(alice,reserved.payout.id);assert.ok(statement.includes("Prior recovery withheld"));await F.cancelPayout(admin,reserved.payout.id,{revision:reserved.payout.revision,reason:"Synthetic reservation release; no transfer made."});assert.equal((await F.earnings(alice)).balance.recoverable,50000);const again=await F.reservePayout(admin,aid,{...body,requestKey:crypto.randomUUID()});assert.equal(again.payout.amount,50000);await F.completePayout(admin,again.payout.id,{revision:again.payout.revision,reference:"FIXTURE-RECOVERY-PAYOUT-001",transferDate:new Date(Date.now()-1000).toISOString(),confirmExternalTransfer:true,reason:"Synthetic net payout recording only."});assert.equal((await F.earnings(alice)).balance.recoverable,0);assert.equal((await M.Payout.findById(payout.id)).amount,100000);
 });
 await pass("partial COD cancellation reduces unpaid balance without inventing a refund or immediate payout",async()=>{
  const body={checkoutToken:crypto.randomUUID(),paymentMethod:"cod-partial",deliveryMethod:"standard",shippingAddress:fixture.shippingAddress,items:[{id:String(product._id),quantity:2,selectedSize:"M",selectedColor:"Black"}]};
  const post=async(route,data)=>{const res=await fetch(base.replace("/marketplace","/payments")+route,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token(alice)},body:JSON.stringify(data)});const result=await res.json();assert.equal(res.status,200,JSON.stringify(result));return result;};const quoted=await post("/checkout/quote",body);body.expectedTotal=quoted.quote.pricing.finalTotal;const started=await post("/razorpay/order",body);await post("/razorpay/verify",{...gateway.capture(started.razorpayOrderId),checkoutToken:body.checkoutToken});let cod=await Order.findOne({checkoutToken:body.checkoutToken});const e=await M.Entitlement.findOne({order:cod._id}),R=require("../../utils/marketplace/resolution");const r=await R.create(admin,String(e._id),{requestKey:crypto.randomUUID(),kind:"cancellation",quantity:1,restockQuantity:1,reason:"Synthetic one-unit cancellation after verified COD advance."});assert.equal(r.resolution.customerCreditPaise,55000);assert.equal(r.resolution.customerRefundPaise,0);cod=await Order.findById(cod._id);assert.equal(cod.payment.amountDue,quoted.quote.pricing.finalTotal-550-started.amountRupees);assert.equal((await F.earnings(alice)).earnings.find(row=>row.orderId===String(cod._id)).eligibleAmount,0);
  const collection={requestKey:crypto.randomUUID(),amount:Math.round(cod.payment.amountDue*100),reference:"FIXTURE-COD-COLLECT-001",collectedAt:new Date(Date.now()-1000).toISOString(),reason:"Synthetic balance collected externally; no real cash involved.",confirmExternalCollection:true};await R.recordCollection(admin,String(cod._id),collection);assert.equal((await R.recordCollection(admin,String(cod._id),collection)).replayed,true);await deliver(cod);assert.equal((await F.earnings(alice)).earnings.find(row=>row.orderId===String(cod._id)).eligibleAmount,50000);
 });
 await pass("simultaneous captured checkouts cannot oversell the last supplier unit",async()=>{
  const l=await publish(bob,"Fixture last-unit concurrency shirt"),live=await S.hydratedListing(await M.Listing.findById(l.id));await S.updateStock(bob,l.id,{revision:l.revision,stockDigest:live.stockDigest,variants:[{size:"M",color:"Black",stock:1}]});
  const post=async(route,body)=>{const res=await fetch(base.replace("/marketplace","/payments")+route,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token(bob)},body:JSON.stringify(body)});return {status:res.status,data:await res.json()};};const bodies=[1,2].map(()=>({checkoutToken:crypto.randomUUID(),paymentMethod:"razorpay",deliveryMethod:"standard",shippingAddress:fixture.shippingAddress,items:[{id:l.productId,quantity:1,selectedSize:"M",selectedColor:"Black"}]}));const proofs=[];
  for(const body of bodies){const q=await post("/checkout/quote",body);assert.equal(q.status,200,JSON.stringify(q));body.expectedTotal=q.data.quote.pricing.finalTotal;const started=await post("/razorpay/order",body);assert.equal(started.status,200,JSON.stringify(started));proofs.push({...gateway.capture(started.data.razorpayOrderId),checkoutToken:body.checkoutToken});}
  await Promise.all(proofs.map(proof=>post("/razorpay/verify",proof)));const rows=await Order.find({checkoutToken:{$in:bodies.map(b=>b.checkoutToken)}});assert.equal(rows.filter(o=>o.status==="confirmed"&&o.metadata.inventoryReserved).length,1);assert.equal(rows.filter(o=>o.status==="cancelled").length,1);assert.equal((await Product.findById(l.productId)).variants.Black.M,0);const lost=rows.find(o=>o.status==="cancelled");assert.ok(["pending","manual-required"].includes(lost.refund.status));const earnings=await F.earnings(bob);assert.equal(earnings.earnings.find(e=>e.orderId===String(lost._id)).supplierPayablePaise,50000);assert.equal(earnings.earnings.find(e=>e.orderId===String(lost._id)).eligibleAmount,0);
 });
 let legacyProduct,legacyMixed,legacyFirst;
 const R=require("../../utils/marketplace/resolution");
 const legacyPurchase=(quantity=1)=>({...purchased(legacyProduct,quantity),price:125.01,originalPrice:150});
 const legacyBody=()=>({requestKey:crypto.randomUUID(),kind:"cancellation",quantity:1,restockQuantity:0,reason:"Synthetic cancellation of an unassigned purchased item before dispatch."});
 await pass("admin-only legacy item inspection and cancellation never assign supplier ownership",async()=>{
  legacyProduct=await Product.create({name:"Fixture unassigned catalogue shirt",slug:"fixture-unassigned-shirt",sku:"FIXTURE-UNASSIGNED",category:fixture.draft.category,brand:fixture.draft.brand,price:125.01,image:fixture.draft.images[0],images:fixture.draft.images,sizes:["M"],colors:["Black"],variants:{Black:{M:10}},stock:10});
  legacyMixed=await createOrder([purchased(product),legacyPurchase(2)],"razorpay",true,{couponDiscount:.03,totalAfterCoupon:799.99,shipping:40,finalTotal:839.99});
  const route=`/admin/orders/${legacyMixed._id}`;
  assert.equal((await request(route+"/resolutions",{actor:alice})).status,403);
  const inspected=await request(route+"/resolutions",{actor:admin});assert.equal(inspected.status,200,JSON.stringify(inspected));assert.deepEqual(inspected.items.map(i=>i.itemIndex),[1]);assert.equal(inspected.items[0].unitPricePaise,12501);assert.equal(inspected.items[0].selectedSize,"M");assert.equal(inspected.items[0].selectedColor,"Black");
  const body=legacyBody();assert.equal((await request(route+"/items/1/resolutions",{actor:alice,method:"POST",body})).status,403);
  assert.equal((await request(route+"/items/0/resolutions",{actor:admin,method:"POST",body})).status,409);
  assert.equal((await request(route+"/items/1e0/resolutions",{actor:admin,method:"POST",body})).status,400);
  assert.equal((await request(route+"/items/1/resolutions",{actor:admin,method:"POST",body:{...body,scope:"supplier"}})).status,400);
  const result=await request(route+"/items/1/resolutions",{actor:admin,method:"POST",body});assert.equal(result.status,200,JSON.stringify(result));legacyFirst=result.resolution;assert.equal(legacyFirst.customerRefundPaise,12500);assert.equal(legacyFirst.supplierReversalPaise,0);assert.equal(legacyFirst.scope,"legacy");
  assert.equal((await R.createLegacy(admin,String(legacyMixed._id),1,body)).replayed,true);
  const stored=await M.Resolution.findById(legacyFirst.id);assert.equal(stored.supplier,null);assert.equal(stored.entitlement,null);assert.equal(await M.Entitlement.countDocuments({order:legacyMixed._id}),1);
  assert.equal((await Product.findById(legacyProduct._id).select("+marketplaceAccount")).marketplaceAccount,undefined);
  const own=(await F.supplierOrders(alice)).orders.find(o=>o.orderId===String(legacyMixed._id));assert.equal(own.items.length,1);assert.equal(own.resolutions.length,0);assert.ok(!JSON.stringify(own).includes(legacyProduct.name));
  const current=await Order.findById(legacyMixed._id);assert.equal(current.pricing.finalTotal,839.99);assert.equal(current.items[1].quantity,2);assert.equal(current.payment.refundedAmount,0);
 });
 await pass("concurrent legacy cancellations preserve rounding paise and refund records replay exactly once",async()=>{
  const refund={revision:legacyFirst.revision,reference:"FIXTURE-LEGACY-REFUND-001",refundedAt:new Date(Date.now()-1000).toISOString(),confirmExternalRefund:true};
  assert.equal((await R.recordRefund(admin,legacyFirst.id,refund)).resolution.status,"refunded");assert.equal((await R.recordRefund(admin,legacyFirst.id,refund)).replayed,true);
  const attempts=await Promise.allSettled([R.createLegacy(admin,String(legacyMixed._id),1,legacyBody()),R.createLegacy(admin,String(legacyMixed._id),1,legacyBody())]);assert.equal(attempts.filter(r=>r.status==="fulfilled").length,1);assert.equal(attempts.find(r=>r.status==="rejected").reason.status,409);
  const last=attempts.find(r=>r.status==="fulfilled").value.resolution;assert.equal(last.customerRefundPaise,12501);
  await assert.rejects(R.recordRefund(admin,last.id,{...refund,revision:last.revision}),/reference already recorded/);
  await R.recordRefund(admin,last.id,{...refund,revision:last.revision,reference:"FIXTURE-LEGACY-REFUND-002"});
  const current=await Order.findById(legacyMixed._id);assert.equal(current.payment.refundedAmount,250.01);assert.equal(current.payment.amountPaid,589.98);assert.equal(current.pricing.shipping,40);assert.equal(current.marketplaceResolutions.reduce((n,r)=>n+r.customerCreditPaise,0),25001);
  await deliver(legacyMixed);const e=(await F.earnings(alice)).earnings.find(e=>e.orderId===String(legacyMixed._id));assert.equal(e.eligibleAmount,50000);assert.equal(e.resolvedQuantity,0);assert.equal(e.supplierPayablePaise,50000);
 });
 await pass("legacy COD cancellation restores only reserved stock and reduces the real remaining collection",async()=>{
  const stock=(await Product.findById(legacyProduct._id)).variants.Black.M;
  const body={checkoutToken:crypto.randomUUID(),paymentMethod:"cod-partial",deliveryMethod:"standard",shippingAddress:fixture.shippingAddress,items:[{id:String(product._id),quantity:1,selectedSize:"M",selectedColor:"Black"},{id:String(legacyProduct._id),quantity:1,selectedSize:"M",selectedColor:"Black"}]};
  const post=async(route,b)=>{const r=await fetch(base.replace("/marketplace","/payments")+route,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token(alice)},body:JSON.stringify(b)}),data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;};
  const quote=await post("/checkout/quote",body);body.expectedTotal=quote.quote.pricing.finalTotal;const start=await post("/razorpay/order",body);await post("/razorpay/verify",{...gateway.capture(start.razorpayOrderId),checkoutToken:body.checkoutToken});let cod=await Order.findOne({checkoutToken:body.checkoutToken});
  const purchasedCredit=Math.round(cod.items[1].price*100);const input={...legacyBody(),restockQuantity:1};const cancelled=await R.createLegacy(admin,String(cod._id),1,input);assert.equal(cancelled.resolution.customerCreditPaise,purchasedCredit);assert.equal(cancelled.resolution.customerRefundPaise,0);assert.equal((await R.createLegacy(admin,String(cod._id),1,input)).replayed,true);assert.equal((await Product.findById(legacyProduct._id)).variants.Black.M,stock);
  cod=await Order.findById(cod._id);assert.equal(Math.round(cod.payment.amountDue*100),Math.round(quote.quote.pricing.finalTotal*100)-purchasedCredit-Math.round(start.amountRupees*100));
  const collect={requestKey:crypto.randomUUID(),amount:Math.round(cod.payment.amountDue*100),reference:"FIXTURE-LEGACY-COD-COLLECTION",collectedAt:new Date(Date.now()-1000).toISOString(),reason:"Synthetic completed external COD collection only.",confirmExternalCollection:true};await R.recordCollection(admin,String(cod._id),collect);await deliver(cod);assert.equal((await F.earnings(alice)).earnings.find(e=>e.orderId===String(cod._id)).eligibleAmount,50000);assert.equal(await M.Entitlement.countDocuments({order:cod._id}),1);
 });
 await pass("legacy returns require delivery and cannot restore unreserved or reassigned stock",async()=>{
  const o=await createOrder([purchased(product),legacyPurchase()]);const body={...legacyBody(),kind:"return",restockQuantity:1,reason:"Synthetic returned item physically received and inspected."};
  await assert.rejects(R.createLegacy(admin,String(o._id),1,body),/delivery/);
  await Order.collection.updateOne({_id:o._id},{$set:{status:"shipped"}});await assert.rejects(R.createLegacy(admin,String(o._id),1,legacyBody()),/Dispatched/);
  await deliver(o);await assert.rejects(R.createLegacy(admin,String(o._id),1,body),/stock reservation/);
  await Order.collection.updateOne({_id:o._id},{$set:{"metadata.inventoryReserved":true}});await Product.collection.updateOne({_id:legacyProduct._id},{$set:{marketplaceAccount:new mongoose.Types.ObjectId(aid)}});
  await assert.rejects(R.createLegacy(admin,String(o._id),1,body),/ownership changed/);await Product.collection.updateOne({_id:legacyProduct._id},{$unset:{marketplaceAccount:""}});
  const returned=await R.createLegacy(admin,String(o._id),1,{...body,restockQuantity:0});assert.equal(returned.resolution.customerRefundPaise,12501);assert.equal(returned.resolution.supplierReversalPaise,0);
  const refund={revision:returned.resolution.revision,reference:"FIXTURE-LEGACY-RETURN-REFUND",refundedAt:new Date(Date.now()-1000).toISOString(),confirmExternalRefund:true};await R.recordRefund(admin,returned.resolution.id,refund);assert.equal((await M.Entitlement.findOne({order:o._id})).resolvedQuantity,0);
 });
 await pass("item resolution updates customer shipment snapshots without cancelling remaining legacy items",async()=>{
  const mixed=await createOrder([purchased(product),legacyPurchase()]),e=await M.Entitlement.findOne({order:mixed._id});
  await R.create(admin,String(e._id),legacyBody());const current=await Order.findById(mixed._id);assert.equal(current.supplierShipments.length,1);assert.equal(current.supplierShipments[0].status,"cancelled");assert.deepEqual([...current.supplierShipments[0].itemIndices],[0]);assert.notEqual(current.status,"cancelled");assert.equal(current.items[1].quantity,1);assert.equal(current.marketplaceResolutions.length,1);assert.equal(current.marketplaceResolutions[0].itemIndex,0);
 });
 await pass("ordinary orders and damaged supplier ownership cannot use legacy item controls",async()=>{
  const ordinary=await createOrder([legacyPurchase()]);await assert.rejects(R.inspectLegacy(admin,String(ordinary._id)),/ordinary-order/);await assert.rejects(R.createLegacy(admin,String(ordinary._id),0,legacyBody()),/ordinary-order/);
  const damaged=await createOrder([purchased(product),legacyPurchase()]);await Order.collection.updateOne({_id:damaged._id},{$unset:{"items.0.marketplace":""}});
  await assert.rejects(R.inspectLegacy(admin,String(damaged._id)),/ownership requires reconciliation/);await assert.rejects(R.createLegacy(admin,String(damaged._id),0,legacyBody()),/ownership requires reconciliation/);
  assert.equal(await M.Resolution.countDocuments({order:damaged._id}),0);
 });
 await pass("password change invalidates old supplier sessions and keeps the new session usable",async()=>{const old=token(alice);const changed=await S.changePassword(alice,{currentPassword:"Fixture-Supplier-A-123",newPassword:"Fixture-Supplier-A-New-123"});const bad=await fetch(base.replace("/marketplace","/auth/me"),{headers:{Authorization:"Bearer "+old}});assert.equal(bad.status,401);const good=await fetch(base.replace("/marketplace","/auth/me"),{headers:{Authorization:"Bearer "+changed.token}});assert.equal(good.status,200);alice=await User.findById(alice._id).select("+authVersion");});
 await pass("financial preview enforces supplier protection and costs are idempotent/admin only",async()=>{await assert.rejects(S.financialPreview(alice,listing.id,{prices:fixture.prices}),/Admin/);const exp={requestKey:crypto.randomUUID(),category:"packaging",amount:1250,date:new Date(Date.now()-1000).toISOString(),reference:"FIXTURE-INVOICE-001",reason:"Synthetic cost, no payment actually made.",paidBy:"platform"};await F.addExpense(admin,exp);assert.equal((await F.addExpense(admin,exp)).replayed,true);const report=await F.reporting(admin);assert.equal(report.report.platformExpensesPaise,1250);assert.equal(report.expenses.length,1);});
 await pass("guest and account COD capture ₹99 of ₹599 once after interruption, failure and repeated callbacks", async () => {
  await require("./product-cod.cjs")({base,admin,alice,publish,token,gateway,fixture});
 });
 await pass("standard COD confirms once without a gateway, isolates two suppliers and reconciles actual cash", async () => {
  await require("./standard-cod.cjs")({ base, admin, alice, bob, aid, bid, publish, token, gateway, fixture });
 });
 await pass("suspension blocks new listings/checkouts while existing resolution records remain accessible",async()=>{const a=await M.Account.findById(aid);await S.setStatus(admin,aid,{revision:a.__v,status:"suspended",reason:"Synthetic suspension retains historical orders and payout records."});await assert.rejects(S.saveDraft(alice,null,{draft:fixture.draft}),{code:"MARKETPLACE_SUPPLIER_INACTIVE"});assert.equal((await S.getPayment(alice)).destination.status,"verified");assert.equal((await F.listPayouts(alice)).payouts[0].status,"paid");assert.equal((await Product.findById(product._id)).isActive,false);});
 await pass("ledger and audit records reject mutation",async()=>{await assert.rejects(M.Ledger.updateOne({},{$set:{amount:1}}),/Append-only/);await assert.rejects(M.Audit.deleteMany({}),/Append-only/);});
 const out=path.resolve("test-results/marketplace-mongo.json");fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify({database:"Disposable random loopback database; dropped after test",provider:"No real provider or bank call",results},null,2));
 console.log(`Completed ${results.length} real database/HTTP marketplace checks.`);
 await mongoose.connection.db.dropDatabase();
}
run().catch(error=>{fs.mkdirSync("test-results",{recursive:true});fs.writeFileSync("test-results/marketplace-failure.json",JSON.stringify({results,error:error.stack},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await mongoose.disconnect();});
