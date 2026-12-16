"use strict";
const { Batch, Draft } = require("../models/CatalogueDraft");
const { address, enqueue, active } = require("../utils/partner/privateCatalogue");

const { validatedMapping,validateRows,readCorrections } = require("../utils/partner/catalogueUpload");

module.exports = (router, handle, bad) => {
  // Mounted inside the existing authenticated, rate-limited admin router.
  router.use("/drafts", (_req,res,next)=>{ res.set("Cache-Control","private, no-store"); next(); });
  router.get("/drafts", handle(async () => {
    const jobs=await Batch.find().select("-lease -actor -generation -feed").sort({updatedAt:-1}).limit(100).lean();
    const counts=await Draft.aggregate([
      {$match:{batch:{$in:jobs.map(j=>j._id)}}},
      {$group:{_id:"$batch",products:{$sum:1},choices:{$sum:{$size:"$options"}},
        pages:{$sum:{$cond:[{$eq:["$method","page"]},1,0]}},
        bulk:{$sum:{$cond:[{$eq:["$method","bulk"]},1,0]}}}}
    ]);
    const summaries=new Map(counts.map(c=>[String(c._id),c]));
    return {drafts:jobs.map(j=>({...j,...summaries.get(String(j._id)),active:active.includes(j.status)}))};
  }));
  router.get("/drafts/:id/corrections",handle(async req=>{
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw bad("Select an existing draft.");
    const job=await Batch.findById(req.params.id).select("kind +corrections").lean();
    if (job?.kind!=="file") throw bad("This file report is no longer current.");
    return {corrections:job.corrections||[]};
  }));
  router.get("/drafts/:id",handle(async req=>{
    const {after}=req.query;
    if (![req.params.id,...(after!==undefined?[after]:[])].every(id=>typeof id==="string" && /^[a-f\d]{24}$/i.test(id)))
      throw bad("Select an existing draft.");
    const items=await Draft.find({batch:req.params.id,...(after?{_id:{$gt:after}}:{})})
      .select("url facts options externalId observedAt method source").sort({_id:1}).limit(26).lean();
    return {items:items.slice(0,25),next:items.length>25 ? items[24]._id : null};
  }));
  router.post("/drafts",handle(async req=>{
    const {urls, rows}=req.body||{};
    if (!Array.isArray(urls) || !urls.length || urls.length>20) throw bad("Enter up to 20 public brand URLs.");
    if (rows!==undefined && (!Array.isArray(rows) || rows.length<1 || rows.length>2000 ||
        urls.length!==1 || !rows.every(row=>row && typeof row==="object" && !Array.isArray(row))))
      throw bad("Upload up to 2,000 products from a single brand per file.");
    let targets;
    try {
      targets=urls.map(url=>address(url));
    } catch { throw bad("Use public HTTPS addresses. Every file link must belong to the brand website."); }
    if(new Set(targets.map(u=>new URL(u).origin)).size!==targets.length)
      throw bad("Use one entry point per brand website in this batch.");
    const results=[];
    if (rows) {
      const mapping=validatedMapping(req.body.mapping);
      if (req.body.mapping!==undefined && !mapping) throw bad("Review the file column mapping.");
      const file=validateRows(rows,new URL(targets[0]).origin);
      if (!file.rows.length) throw bad("No valid file products. Check product names, options and official links.");
      const report=readCorrections(req.body,rows,file.rejected);
      if (!report) throw bad("Refresh the file preview and check row numbers.");
      const result=await enqueue(targets[0],req.user._id,file.rows,mapping,report);
      return {results:[result],rejected:file.rejected};
    }
    for(const target of targets) results.push(await enqueue(target,req.user._id));
    return {results};
  }));
};
