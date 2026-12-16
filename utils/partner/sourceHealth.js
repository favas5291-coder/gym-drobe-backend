"use strict";
const {read} = require("./access");
const {usableAddress} = require("./catalogueGaps");
const {classify} = require("./verificationQueue");
const {Connection, Job} = require("../../models/PartnerImport");
const adapters = require("./adapters");
const invalid = () => Object.assign(Error("Check catalogue identifiers, brand and currency."),{code:"BAD_CATALOGUE"});
const kind = s => s.credential ? "integration" : s.feed ? "feed" : "website";
function rejectChallenge(html) {
  if (/<title[^>]*>\s*(?:access denied|attention required|just a moment|captcha|sign in|login)\b|<input\b[^>]*type\s*=\s*["']?password\b|<form\b[^>]*(?:challenge-form|captcha)/i.test(html))
    throw Object.assign(Error("Website access required. Use the official catalogue."),{httpStatus:403});
}
function suspect(s) {
  return !s.credential && !s.lastSuccess && !s.lastGoodVerification?.at &&
    !s.discoveredFeed && s.feed === s.origin + "/";
}
// Only a bare anonymous homepage with no previous success can be mistaken for
// a website. Keep the candidate private and never alter the live source.
async function candidate(source,reader=read) {
  if (!suspect(source)) return null;
  const result=await require("./crawl").fetchPage(source,source.feed,
    ["text/html","application/xhtml+xml","application/json","application/feed+json","application/xml","text/xml","text/csv","application/csv"],reader);
  if(!["text/html","application/xhtml+xml"].includes(result.type)) return null;
  if(result.url && result.url!==source.feed) throw invalid();
  const d=adapters.detectWebsite(source,result.buffer.toString());
  if (d.feed===source.feed) throw invalid();
  return {platform:d.platform,feed:d.feed||"",discoveredFeed:!!d.feed};
}
const normal = v => String(v||"").trim().toLowerCase().replace(/[\s._-]+/g,"");
function sample(source,rows) {
  for(const row of rows) {
    if (!row || typeof row.name!=="string" || !row.name.trim() ||
        (source.brand && row.brand && normal(source.brand)!==normal(row.brand)) ||
        row.currency && row.currency!==(source.currency||"INR")) continue;
    if (row.url && !usableAddress(row.url,source.origin)) continue;
    const offers = row.variants?.length ? row.variants : [row];
    if(!Array.isArray(offers) || !offers.some(v=>v && (v.currency||row.currency||source.currency)===(source.currency||"INR")
      && (v.id || v.sku || row.id || row.sku || row.url)
      && [v.sourcePrice,v.supplierCost,row.sourcePrice,row.supplierCost].some(n=>
        typeof n!=="object" && /^\d+(?:\.\d{1,2})?$/.test(String(n)) && Number(n)>0))) continue;
    return ["id","sku","name","brand","url","category","currency","sourcePrice","supplierCost","mrp","variants","stock","availability"]
      .filter(k=>row[k]!=null || offers.some(v=>v?.[k]!=null));
  }
  return null;
}
async function check(original,reader=read) {
  const source={...original};
  const previous=original.lastReadable?.checkedAt || original.lastGoodVerification?.at || original.lastSuccess;
  const result={type:kind(source),stage:"detection",valid:false,issue:null,revision:source.configurationRevision||0,
    checkedAt:new Date(),lastGoodAt:previous||null,fields:[]};
  try {
    const replacement=await candidate(source,reader);
    if(replacement){ Object.assign(source,replacement);result.type="website"; }
    if(!source.platform){
      const detected=await adapters.detect(source,reader);
      if(detected.feed && !source.feed) source.discoveredFeed=true;
      Object.assign(source,detected);
    }
    result.stage="catalogue";
    result.platform=source.platform;
    let cursor=null;
    for(let pass=0;pass<3;pass++) {
      const page=await adapters.page(source,cursor,reader,undefined,{mode:"prepare",verifyScope:"catalogue"});
      const fields=sample(source,page.rows);
      if(fields) return {...result,stage:"complete",valid:true,fields,lastGoodAt:result.checkedAt};
      if(page.rows.length) throw invalid();
      if(!page.next) return {...result,issue:page.skipped?"no-catalogue":"empty"};
      cursor=page.next;
    }
    return {...result,issue:"partial"};
  } catch(e) {
    result.issue=classify(e);
    if (Number.isInteger(e.httpStatus)) result.httpStatus=e.httpStatus;
    if (["POLICY_UNKNOWN","POLICY_DELAY","ROBOTS_DENIED"].includes(e.code)) result.policy=e.code;
    if(result.issue==="unreachable") result.retryAt=new Date(Date.now()+Math.max(30000,e.retryAfterMs||0));
    return result;
  }
}
async function testSaved(body,bad,reader=read) {
  const {source:id,revision}=body||{};
  if(typeof id!=="string"||!/^[a-f\d]{24}$/i.test(id)||!Number.isSafeInteger(revision)||revision<0)
    throw bad("Select a saved connection and refresh.");
  const filter={_id:id,configurationRevision:revision,paused:{$ne:true}};
  if(await Job.exists({connection:id,active:true})) throw bad("Finish the active catalogue check first.");
  const until=new Date(Date.now()+90000);
  const source=await Connection.findOneAndUpdate({...filter,$or:[{connectionTestUntil:null},{connectionTestUntil:{$lte:new Date()}}]},
    {$set:{connectionTestUntil:until}},{returnDocument:"after",timestamps:false}).select("+credential").lean();
  if(!source) throw bad("Refresh this connection or wait for its active check.");
  const connection=await check(source,reader);
  const retry=connection.retryAt || new Date(Date.now()+10000);
  const saved=await Connection.updateOne({...filter,connectionTestUntil:until},{$set:{connectionTestUntil:retry,
    catalogueCheck:connection,...(connection.valid?{lastReadable:connection}:{})}},{timestamps:false});
  if(!saved.matchedCount) throw bad("Connection changed. Refresh before testing again.");
  return {connection};
}
module.exports={check,testSaved,candidate,suspect,sample,kind,rejectChallenge};

// One migration for legacy unreadable-policy failures. No retry of explicit
// prohibitions, no privileged access, no changes to live terms. Only an
// incomplete, anonymous, operator-configured source with no records qualifies.
async function recover(c,latest,reader=read) {
  const unresolved = /Cannot confirm website crawl permission/.test(latest?.scanError||"");
  if(!latest || latest.active || c.paused || c.lastSuccess || c.lastReadable || !c.supplier ||
     (latest.observedRevision!=null && latest.observedRevision!==c.configurationRevision) ||
     !unresolved || latest.issue!=="needs-access" || c.feed && c.feed!==c.origin+"/") return;
  const {Listing}=require("../../models/PartnerImport");
  if(await Listing.exists({connection:c._id})) return;
  const condition={_id:c._id,configurationRevision:c.configurationRevision,paused:{$ne:true},
    recoveryVersion:{$ne:1},configuredBy:{$type:"objectId"},credential:{$in:[null,""]},
    "verificationRequest.after":null,"mrpDraft.mode":"auto",lastSuccess:null};
  if(!await Connection.exists(condition)) return;
  const connection=await testSaved({source:String(c._id),revision:c.configurationRevision},Error,reader);
  const {valid,stage,issue,policy,httpStatus,fields}=connection.connection;
  const saved=await Connection.updateOne(condition,{$set:{recoveryVersion:1}});
  if(!saved.matchedCount)return;
  let queued=false;
  if(valid && !await Job.exists({connection:c._id,active:true})){
    const source=await Connection.findOne({...condition,recoveryVersion:1}).select("configuredBy").lean();
    if(source) {
      const next=await require("./verificationQueue").request(
        {source:String(c._id),revision:c.configurationRevision},source.configuredBy,Error,"verify");
      queued=!!next.scheduled;
    }
  }
  console.info("Catalogue access reassessment",JSON.stringify({
    key:require("./discoveryReport").key(c._id),valid,stage,issue,policy,httpStatus,fields,queued
  }));
  return {valid,queued};
}
module.exports.recover=recover;
