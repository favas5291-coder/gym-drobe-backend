"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const D=require("../utils/marketplace/domain"),{supplierTarget}=require("../utils/marketplace/settlement");
const variant={supplierUnitAmount:50000,customerUnitAmount:55000,taxRateBps:0,supplierPromotionMaximumPaise:0,lossBudgetUnitPaise:0};
test("protected ₹500 supplier / ₹550 customer example reconciles exactly",()=>{const f=D.lineFinance(variant,1);assert.equal(f.supplierPayablePaise,50000);assert.equal(f.customerPaidPaise,55000);assert.equal(f.markupBeforeExpensesPaise,5000);assert.equal(f.taxIncludedPaise,0);});
test("platform discounts preserve supplier amounts and reject unapproved losses",()=>{assert.equal(D.lineFinance(variant,1,5000).supplierPayablePaise,50000);assert.throws(()=>D.lineFinance(variant,1,5001),{code:"MARKETPLACE_LOSS_NOT_APPROVED"});assert.equal(D.lineFinance({...variant,lossBudgetUnitPaise:1000},1,6000).markupBeforeExpensesPaise,-1000);});
test("supplier-funded discount is limited to the explicitly agreed unit cap",()=>{const f=D.lineFinance({...variant,supplierPromotionMaximumPaise:1000},2,6000);assert.equal(f.supplierFundedDiscountPaise,2000);assert.equal(f.supplierPayablePaise,98000);assert.equal(f.platformFundedDiscountPaise,4000);});
test("largest-remainder allocations preserve every paise with deterministic ties",()=>{assert.deepEqual(D.allocateExact(1,[1,1,1]),[1,0,0]);assert.deepEqual(D.allocateExact(2,[1,1,1]),[1,1,0]);assert.deepEqual(D.allocateExact(9900,[1]),[9900]);for(let total=0;total<200;total++){const parts=D.allocateExact(total,[3,7,11]);assert.equal(parts.reduce((a,b)=>a+b,0),total);}});
test("prices reject tampered fields, invalid money, MRP excess and undocumented loss",()=>{const d={variants:[{size:null,color:null,supplierUnitAmount:50000,mrpUnitAmount:60000,supplierPromotionMaximumPaise:0}]};assert.throws(()=>D.reviewPrices(d,[{customerUnitAmount:49999,taxRateBps:0}]));assert.throws(()=>D.reviewPrices(d,[{customerUnitAmount:55000,taxRateBps:0,supplierUnitAmount:1}]));assert.throws(()=>D.reviewPrices(d,[{customerUnitAmount:60001,taxRateBps:0}]));assert.throws(()=>D.reviewPrices(d,[{customerUnitAmount:50000,taxRateBps:0,lossBudgetUnitPaise:1}]));assert.equal(D.reviewPrices(d,[{customerUnitAmount:55000,taxRateBps:0}])[0].supplierUnitAmount,50000);assert.throws(()=>D.integer(1.1,"money"));});
test("payment details use authenticated encryption bound to supplier and version",()=>{const k=crypto.randomBytes(32).toString("hex"),d={accountNumber:"12345678901",ifsc:"SBIN0001234"},s=D.seal(d,k,"supplier:1");assert.ok(!JSON.stringify(s).includes(d.accountNumber));assert.deepEqual(D.unseal(s,k,"supplier:1"),d);assert.throws(()=>D.unseal(s,k,"other:1"));assert.throws(()=>D.unseal({...s,tag:"00".repeat(16)},k,"supplier:1"));assert.throws(()=>D.seal(d,"", "supplier:1"),{code:"MARKETPLACE_DATA_KEY_MISSING"});});
test("masked bank and UPI responses do not expose full destination",()=>{const d=D.paymentDetails({accountHolder:"Fixture Supplier",accountNumber:"12345678901",ifsc:"SBIN0001234",upiId:"fixture@bank"});const out=D.maskPayment(d);assert.equal(out.accountNumber,"••••8901");assert.ok(!out.upiId.includes("fixture"));assert.throws(()=>D.paymentDetails({...d,accountNumber:"bad"}));});
const purchased={quantity:2,supplierPayablePaise:100000,terms:{settlementHoldHours:72},returnWindowDays:7};
const e={snapshot:purchased,itemIndex:0,paidAmount:0,reservedAmount:0};
const order={status:"delivered",pricing:{finalTotal:1100},payment:{status:"partially-paid",grossCollected:110,amountDue:990,amountsReconciled:true},delivery:{deliveredAt:new Date("2026-01-01")},returnRequest:{status:"not-requested"},refund:{status:"not-requested"}};
test("COD advance and uncollected COD never unlock full supplier earnings",()=>{const t=supplierTarget(order,e,null,new Date("2026-02-01"));assert.equal(t.amount,0);assert.equal(t.pending,100000);});
test("eligibility waits for delivery, full collection and the longer purchased return window",()=>{const paid={...order,payment:{status:"paid",grossCollected:1100,amountDue:0,amountsReconciled:true}};assert.equal(supplierTarget(paid,e,null,new Date("2026-01-05")).amount,0);assert.equal(supplierTarget(paid,e,null,new Date("2026-01-08T00:00:00.001Z")).amount,100000);assert.equal(supplierTarget({...paid,status:"processing",delivery:{}},e,null,new Date("2026-02-01")).amount,0);});
test("partial returns reverse only affected quantity and keep already-paid recovery explicit",()=>{const paid={...order,payment:{status:"partially-refunded",grossCollected:1100,amountDue:0,amountsReconciled:true},returnRequest:{status:"completed",type:"return",items:[{index:0,quantity:1}]}};const t=supplierTarget(paid,{...e,paidAmount:100000},null,new Date("2026-02-01"));assert.equal(t.amount,50000);assert.equal(t.reversed,50000);assert.equal(Math.max(0,100000-t.amount),50000);assert.deepEqual(supplierTarget(paid,e,null,new Date("2026-02-01")),t);});
test("open returns and uncertain refunds block eligibility",()=>{const paid={...order,payment:{status:"paid",grossCollected:1100,amountDue:0,amountsReconciled:true}};assert.equal(supplierTarget({...paid,refund:{status:"pending"}},e,null,new Date("2026-02-01")).amount,0);assert.equal(supplierTarget({...paid,returnRequest:{status:"requested",items:[{index:0,quantity:1}]}},e,null,new Date("2026-02-01")).amount,0);});
test("CSV statements quote values and neutralize spreadsheet formulas",()=>{assert.equal(D.csv([["=HYPERLINK(1)",'a"b',500]]),'"\'=HYPERLINK(1)","a""b","500"');});

test("immutable payout item snapshots hydrate without a default overwriting stored items",async()=>{const M=require("../models/Marketplace"),mongoose=require("mongoose"),id=()=>new mongoose.Types.ObjectId();const p=M.Payout.hydrate({_id:id(),supplier:id(),requestKey:"fixture-hydration",items:[{earningId:String(id()),amount:50000}],amount:50000,destination:id(),destinationMasked:{accountHolder:"Fixture"},status:"reserved",__v:0});p.status="paid";await p.validate();assert.equal(p.items[0].amount,50000);p.items=[{amount:1}];await assert.rejects(p.validate(),/immutable/);assert.equal(p.items[0].amount,50000);});
test("shipping allocations may exceed merchandise without losing a paise",()=>{assert.deepEqual(D.allocateExact(9900,[100,200]),[3300,6600]);});

test("item cancellation credits reduce the COD collection requirement while original totals stay immutable",()=>{const R=require("../utils/marketplace/resolution"),o={pricing:{finalTotal:1100},marketplaceResolutions:[{kind:"cancellation",customerCreditPaise:55000}],payment:{amountsReconciled:true,grossCollected:110,amountPaid:110,refundedAmount:0,amountDue:440,status:"partially-paid"}};assert.equal(R.effectiveTotal(o),55000);assert.equal(o.pricing.finalTotal,1100);assert.throws(()=>R.collection(o),/Reconcile/);assert.deepEqual(R.collection(o,false),{gross:11000,refund:0,retained:11000});o.payment.grossCollected=550;o.payment.amountPaid=550;o.payment.amountDue=0;o.payment.status="paid";assert.equal(R.collection(o).gross,55000);});

test("immutable supplier shipment membership hydrates and permits status updates without losing item indices",async()=>{const M=require("../models/Marketplace"),mongoose=require("mongoose"),id=()=>new mongoose.Types.ObjectId();const g=M.Fulfilment.hydrate({_id:id(),order:id(),supplier:id(),itemIndices:[0,2],status:"pending",history:[],__v:0});g.status="accepted";await g.validate();assert.deepEqual([...g.itemIndices],[0,2]);g.itemIndices=[1];await assert.rejects(g.validate(),/immutable/);});

test("disabled marketplace models require explicit supporting collection/index initialization",()=>{for(const model of Object.values(require("../models/Marketplace"))){assert.equal(model.schema.options.autoCreate,false,model.modelName);assert.equal(model.schema.options.autoIndex,false,model.modelName);}});

test("supplement expiry rejects impossible dates and malformed category arrays before publication",()=>{const f=require("./fixtures/marketplace-data.cjs"),base={...f.draft,category:"Supplements",batch:"TEST-BATCH"};for(const expiryDate of ["2027-13-01","2027-02-31","not-a-date","2020-01-01"])assert.throws(()=>D.draft({...base,expiryDate},true),/expiry/);assert.equal(D.draft({...base,expiryDate:"2030-12-01"},true).expiryDate,"2030-12-01");assert.throws(()=>D.draft({...f.draft,variantImages:"bad"}),/variant image groups/);assert.throws(()=>D.draft({...f.draft,careInstructions:{bad:true}}),/care instructions/);});

test("legacy item resolutions cannot manufacture supplier ownership or supplier adjustments",async()=>{
 const M=require("../models/Marketplace"),mongoose=require("mongoose"),id=()=>new mongoose.Types.ObjectId();
 const row={scope:"legacy",order:id(),itemIndex:1,requestKey:"fixture-legacy-resolution",kind:"cancellation",quantity:1,customerCreditPaise:12500,customerRefundPaise:12500,supplierReversalPaise:0,reason:"Synthetic purchased item cancellation.",restockedQuantity:0,status:"refund-pending",actor:id()};
 await new M.Resolution(row).validate();await assert.rejects(new M.Resolution({...row,supplier:id()}).validate(),/cannot create supplier/);await assert.rejects(new M.Resolution({...row,entitlement:id()}).validate(),/cannot create supplier/);await assert.rejects(new M.Resolution({...row,supplierReversalPaise:1}).validate(),/cannot create supplier/);
 await assert.rejects(new M.Resolution({...row,scope:"supplier"}).validate(),/supplier.*required|entitlement.*required/);
 const fields={...row,supplier:id(),entitlement:id()};delete fields.scope;const old=M.Resolution.hydrate(fields);assert.equal(old.scope,undefined);assert.equal(old.isModified("scope"),false);await old.validate();
});

test("supplier delivery keeps the six allowed fields, without duplicating the district or locality", () => {
  const { marketplaceAddress } = require("../utils/supplierAddress");
  const address = {
    fullName: "Customer", addressLine: "Flat 5", city: "Town",
    state: "Example", pincode: "123456", phone: "9000000000",
  };
  assert.deepEqual(marketplaceAddress(address), address);
  assert.deepEqual(marketplaceAddress({
    ...address, locality: "North", district: "District", email: "private@example.test",
  }), { ...address, addressLine: "Flat 5, North, District" });
  assert.deepEqual(marketplaceAddress({
    ...address, addressLine: "Flat 5, North", locality: "north", district: "Town",
  }), { ...address, addressLine: "Flat 5, North" });
});
