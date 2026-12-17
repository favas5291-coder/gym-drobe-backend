"use strict";
const { createHash, randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { Batch, Draft } = require("../../models/CatalogueDraft");
const { canonicalUrl } = require("./identity");
const { plain } = require("./product");
const { read } = require("./access");
const { fetchPage } = require("./crawl");
const adapters = require("./adapters");
const active = ["queued","reading","retrying"];
const digest = text => createHash("sha256").update(text).digest("hex");

function address(value, origin) {
  if (typeof value !== "string" || !value.trim()) throw Error("Missing URL");
  const target = new URL(canonicalUrl(value, origin));
  if (!require("./catalogueGaps").usableAddress(target.href,target.origin) || /[?&](?:key|api[_-]?key|.*token|signature|auth|password|email|session|code|x-amz-.*)=/i.test(target.search) ||
      /\/(?:account|cart|checkout|orders|admin|login|logout)(?:\/|$)/i.test(target.pathname))
    throw Error("Use a public product or catalogue URL.");
  return target.href;
}
function allowed(raw, keys) {
  const out = {};
  for (const key of keys) {
    const v = raw?.[key];
    if (typeof v === "number" && Number.isFinite(v) || typeof v === "boolean") out[key]=v;
    else if (typeof v === "string" && v.trim()) out[key]=plain(v, 500);
  }
  return out;
}
// Keep label details at the declared scope. Flavours can have different
// nutrition, ingredients and allergen declarations within a single product.
const labelFields = ["ingredients","servings","servingSize","allergens","warnings",
  "nutritionPerServing","nutritionPer100g","usage","storage","manufacturer","importer",
  "weight","weightUnit","shippingWeight","pack","warranty",
  "countryOfOrigin","packageContents","modelNumber","styleCode","shelfLife","batchNumber","expiryDate","bestBefore",
  "material","fit","dimensions","care","sizeGuide","returnPolicy"];
function facts(raw, origin) {
  const url = address(raw.url, origin);
  if (url === origin + "/" || !plain(raw.name)) throw Error("Identify the actual product.");
  const info = allowed(raw, ["name","category","brand","gender","currency","unsupported","flavour","flavor",...labelFields]);
  const variants = raw.variants?.length ? raw.variants : [{...raw,id:raw.variantId}];
  if (!Array.isArray(variants) || variants.length > 1000) throw Error("Invalid choices");
  const options = variants.map(v => {
    const option = allowed(v, ["id","sku","barcode","size","color","flavour","flavor",...labelFields,
      "sourcePrice","regularPrice","mrp","currency","stock","availability","conditionalPrice"]);
    if (!Object.keys(option).some(k=>!["currency","conditionalPrice"].includes(k))) throw Error("Empty choice");
    if (v?.url) option.url = address(v.url, origin);
    return option;
  });
  const result = {url,externalId:plain(raw.id,256) || undefined, facts:info,options};
  if (Buffer.byteLength(JSON.stringify(result)) > 250000) throw Error("Oversized facts");
  return result;
}
// Never replace an intact observation with a failed page fallback or
// a subset of its original options. A partial scan keeps the prior date.
function regressed(old, next) {
  if (next.facts.unsupported || old.options.length > next.options.length) return true;
  const key = o => o.id != null ? "id:"+o.id : o.sku ? "sku:"+o.sku :
    JSON.stringify([o.color,o.size,o.pack,o.weight,o.flavour || o.flavor]);
  const choices = new Map(next.options.map(v => [key(v), v]));
  if (choices.size !== next.options.length) return true;
  return old.options.some(option => {
    const current = choices.get(key(option));
    return !current || ["sku","barcode","color","size","weight","flavour","flavor","pack"].some(
      field => option[field] != null && option[field] !== current[field]
    ) || ["mrp","sourcePrice","stock","availability"].some(
      field => option[field] != null && current[field] == null
    );
  });
}
// A private upload can supply candidate facts only. It cannot create a verified
// price, set a release flag, attach a seller, or forward credentials.
async function enqueue(entry, actor, rows, mapping, {lines,corrections=[]}={}) {
  const url = address(entry);
  const origin = new URL(url).origin;
  const kind = rows ? "file" : /\.(?:json|xml|csv)$/i.test(new URL(url).pathname) ? "feed" : "website";
  const fields = {entry:url, actor, kind, generation:randomUUID(), status:"queued",
    attempts:0, page:0, skipped:0, repeated:0, added:0, checked:0, due:new Date(),
    ...(rows && mapping ? {mapping} : {}), fileRejected:corrections.length,corrections,
    rows:lines ? rows.map((r,i)=>({...r,sourceRows:lines[i]})) : rows || [],
    visited:[], notice:"", platform:"", cursor:"", feed:"", observedAt:null};
  try {
    const job = await Batch.findOneAndUpdate({origin,status:{$nin:active}},{$set:fields},
      {upsert:true,returnDocument:"after"});
    require("./queueWake").wake("draft");
    return {origin, id:job.id, queued:true};
  } catch(error) {
    if (error.code !== 11000) throw error;
    const existing=await Batch.findOne({origin}).select("status").lean();
    return {origin,id:existing?._id,status:existing?.status,queued:false,
      message:"An import is already running for this website."};
  }
}

async function retrieve(job, reader) {
  if (job.kind === "file") {
    const offset = job.page*100;
    return {rows:job.rows.slice(offset,offset+100),next:job.rows.length>offset+100 ? String(offset+100) : null,method:"file"};
  }
  const source = {origin:job.origin,entryUrl:job.entry,privateDraft:true,awaitingPublication:true,repairEnabled:true};
  // All requests, including automatically advertised feeds, remain anonymous
  // and subject to the public crawler rules and the standard redirect checks.
  const safe = (s, url, types, opts={}) => {
    address(url, s.origin);
    if (opts.beforeRedirect || new URL(url,s.origin).pathname === "/robots.txt")
      return reader(s,url,types,{...opts,anonymous:true});
    return fetchPage(s,url,types,reader,opts.etag);
  };
  let detected;
  if (job.platform) detected={platform:job.platform,feed:job.feed};
  else if (job.kind === "feed") detected={platform:"feed",feed:job.entry};
  else if (job.entry !== job.origin+"/") detected={platform:"sitemap"};
  else detected=await adapters.detect(source,safe);
  Object.assign(source,detected);
  const result = await adapters.page(source, job.cursor || null, safe, undefined, job);
  return {...result, platform:source.platform, feed:source.feed};
}
function failure(error, attempt) {
  if (error.code==="POLICY_UNKNOWN")
    return {status:"blocked",notice:"Website policy could not be read. Supply an official catalogue or spreadsheet."};
  if (error.code!=="POLICY_DELAY" && ([401,403].includes(error.httpStatus) || /robots|permission|denied|access required/i.test(error.message)))
    return {status:"blocked",notice:"Needs access. Supply a permitted feed or spreadsheet."};
  if (error.code==="POLICY_DELAY" || error.httpStatus === 429 || error.retryAfterMs || error.httpStatus >= 500 ||
      /timeout|timed out|temporar|network|ENOTFOUND|ECONN|EAI_AGAIN/i.test(error.message)) {
    if (attempt < 4) return {status:"retrying",notice:"Source temporarily unreachable. Retry scheduled.",
      due:new Date(Date.now()+Math.max(15000*2**attempt,Number(error.retryAfterMs)||0))};
    return {status:"blocked",notice:"Source unavailable after retries. Check the URL or upload a file."};
  }
  return {status:"blocked",notice:"Scan incomplete. Check the page or supply a catalogue feed."};
}
async function tick(reader = read, state) {
  const now = new Date(), lease = randomUUID();
  const batch = await Batch.findOneAndUpdate({status:{$in:active},due:{$lte:now},
    $or:[{until:null},{until:{$lte:now}}]},
    {$set:{lease,until:new Date(Date.now()+120000),status:"reading"}},
    {sort:{due:1},returnDocument:"after"}).select("+rows +visited +cursor").lean();
  if (!batch) return false;
  const fence = {_id:batch._id,lease,generation:batch.generation};
  const heartbeat = setInterval(() => {
    Batch.updateOne(fence,{$set:{until:new Date(Date.now()+120000)}}).catch(()=>{});
  },30000);
  try {
    const data=await retrieve(batch,reader);
    const next=data.next ? String(data.next) : "";
    const seen=next && digest(next);
    const loop=next && (batch.visited.includes(seen) || batch.page>=2000 || next.length>2000000);
    const method=data.method || (data.discoveryMethod==="sitemap" ? "page" : "bulk");
    const options=new Map(), tableRows=new Map(), parseIssues=[];
    let errors=0, repeated=0;
    for(const raw of data.rows) {
      try {
        const parsed=facts(raw,batch.origin);
        if (options.has(parsed.url)) {
          const first=options.get(parsed.url);
          if(JSON.stringify(first)!==JSON.stringify(parsed)) throw Error("Ambiguous URL");
          repeated++;
        } else {
          options.set(parsed.url,parsed);
          if (batch.kind==="file") tableRows.set(parsed.url,raw.sourceRows);
        }
      } catch {
        errors++;
        if (batch.kind==="file") for(const line of raw?.sourceRows||[]) parseIssues.push([line,"invalid"]);
      }
    }
    const observedAt=new Date();
    await mongoose.connection.transaction(async session=>{
      await require("../operations/automation").checkpoint("drafts",state,session);
      if(!await Batch.exists({...fence,until:{$gt:new Date()}}).session(session)) throw Error("Lease lost");
      const ids = [...options.values()].map(i=>i.externalId).filter(Boolean);
      const old = await Draft.find({batch:batch._id,$or:[{url:{$in:[...options.keys()]}},{externalId:{$in:ids}}]})
        .select("externalId url generation options").session(session).lean();
      const byURL=new Map(old.map(item=>[item.url,item]));
      const byId=new Map(old.filter(o=>o.externalId).map(item=>[item.externalId,item]));
      // A transaction can replay after a conflicting write.
      const writes=[], corrections=[...parseIssues];
      let conflict=0,duplicate=0,added=0;
      for (const record of options.values()) {
        const existing=byURL.get(record.url);
        const byExternal=record.externalId && byId.get(record.externalId);
        if ((byExternal && byExternal.url!==record.url) ||
            (existing?.externalId && existing.externalId!==record.externalId) ||
            (existing && existing.generation!==batch.generation && regressed(existing, record))) {
          conflict++;
          for(const line of tableRows.get(record.url)||[]) corrections.push([line,"conflict"]);
          continue;
        }
        if (existing?.generation===batch.generation) {duplicate++;continue;}
        if (!existing) added++;
        const values={...record,generation:batch.generation,observedAt,method,source:batch.kind};
        writes.push({updateOne:{filter:{batch:batch._id,url:record.url},update:{$set:values},upsert:true}});
        if (record.externalId) byId.set(record.externalId,record);
      }
      if(writes.length) await Draft.bulkWrite(writes,{session});
      const checked=batch.checked+writes.length;
      const skipped=Math.max(batch.skipped,data.skipped||0)+errors+conflict;
      const status=loop?"partial":next?"queued":(skipped||batch.fileRejected)?"partial":checked?"complete":"empty";
      const notice=loop?"Repeated or oversized page cursor. Check coverage.":status==="empty"?"No products found. Try an individual product URL.":
        status==="partial"?"Some options require review. Check the source or supply a file.":"";
      const update={$set:{status,notice,checked,skipped,observedAt,platform:data.platform || "file",
        feed:data.feed || "",cursor:loop?"":next,attempts:0,due:new Date(),until:null,lease:null,
        ...(!next||loop ? {rows:[]} : {})},
        $inc:{page:1,added,repeated:repeated+duplicate+(data.duplicates||0),fileRejected:corrections.length},
        ...((seen && !loop) || corrections.length ? {$push:{
          ...(seen && !loop ? {visited:seen} : {}),
          ...(corrections.length ? {corrections:{$each:corrections}} : {}),
        }} : {})};
      if(!(await Batch.updateOne(fence,update,{session})).matchedCount) throw Error("Lease lost");
    });
  } catch(error) {
    if (error.code === "OWNER_PAUSED") {
      await Batch.updateOne(fence, { $set: { lease:null, until:null, due:new Date() } });
      return false;
    }
    const update=failure(error,batch.attempts+1);
    await Batch.updateOne(fence,{$set:{...update,lease:null,until:null,...(update.status==="blocked"?{rows:[]}: {})},$inc:{attempts:1}});
  } finally { clearInterval(heartbeat); }
  return true;
}
module.exports={address,facts,enqueue,tick,failure,retrieve,active};
