"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {importApproval}=require("../utils/partner/importApproval");
const {decide}=require("../utils/partner/publication");
const {authorized}=require("../utils/partner/storeVisibility");
const origin="https://brand.example.com", supplier="vendor";
const settings={currency:"INR",autoPublish:true,dispatchConfirmed:true,mrpRequired:true,
  interval:5,importNew:true,syncStock:true,syncPrice:true};
const input={supplier,importOnly:false,confirmContent:true,publishOnImport:true};
const approval=(i={},s={},ready=true)=>importApproval({...input,...i},{...settings,...s},origin,"admin",ready);

test("explicit supplier approval covers immediate publication and subsequent sync",()=>{
  const connection={origin,supplier,...settings,...approval()};
  assert.equal(authorized(connection),true);
  assert.equal(authorized({...connection,supplier:"other"}),false);
  for (const mode of ["import","sync"]) {
    const active=(row={},reason="")=>decide(row,{isActive:false},connection,{mode},reason).active;
    assert.equal(active(),true);
    assert.equal(active({publicationState:"blocked"}),true);
    assert.equal(active({overrides:{unpublish:true}}),false);
    assert.equal(active({publicationState:"excluded"}),false);
    assert.equal(active({},"A verified MRP is missing."),false);
  }
});
test("private setup stays private, incomplete approvals fail closed",()=>{
  const staged=importApproval({supplier,importOnly:true},settings,origin,"admin");
  assert.equal(staged.awaitingPublication,true);
  assert.equal(staged.releaseWhenReady,false);
  assert.equal(staged.cataloguePermission,undefined);
  for(const key of Object.keys(settings)) assert.throws(()=>approval({},{[key]:null}),/Confirm/);
  assert.throws(()=>approval({confirmContent:false}),/Confirm/);
  assert.throws(()=>approval({importOnly:true}),/Confirm/);
  assert.throws(()=>approval({},{},false),/Confirm/);
});
