"use strict";
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { Connection, Job, Listing, Audit: PartnerAudit } = require("../../models/PartnerImport");
const { Control } = require("../../models/Purchasing");
const automation = require("./automation");

const Audit = mongoose.model("ScheduleRecovery",new mongoose.Schema({
  actor: mongoose.Schema.Types.ObjectId, at: Date,
  brands: [mongoose.Schema.Types.ObjectId], revision:Number,
}));
const stale = () => Object.assign(Error("Refresh the recovery review."),{conflict:true});

// A null schedule can also mean a paused, inaccessible, empty or currently
// running brand. Require a previously successful, active catalogue.
async function plan(session = null) {
  const state = await Control.findById("global").session(session).lean();
  const paused = process.env.GYMDROBE_SUPERVISOR_REPAIR === "false" || !state || !automation.enabled(state,"catalogue");
  const candidates = paused ? [] : await Connection.find({
    repairEnabled:true,paused:{$ne:true}, interval:{$gt:0}, nextRun:null,
    awaitingPublication:{$ne:true}, lastSuccess:{$type:"date"},
    verificationRequest: null, failures:0, lastError:{$in:["",null]},
    $or:[{syncStock:true},{syncPrice:true}],
  }).select("name interval lastSuccess updatedAt").sort({_id:1}).session(session).lean();
  const due = candidates.filter(b => Date.now()-b.lastSuccess > b.interval*60000+120000);
  const ids = {$in:due.map(b=>b._id)};
  const active = due.length ? await Job.distinct("connection",{connection:ids,active:true}).session(session) : [];
  const published = due.length ? await Listing.distinct("connection",{connection:ids,publicationState:"published",
    product:{$type:"objectId"},discontinued:{$ne:true},publicationHold:{$ne:true},"overrides.unpublish":{$ne:true}}).session(session) : [];
  const previous = due.length ? await PartnerAudit.aggregate([
    {$match:{type:"sync-wake-restored",connection:ids}},
    {$group:{_id:"$connection",at:{$max:"$createdAt"}}},
  ]).session(session) : [];
  const tasks = due.filter(b=>!previous.some(r=>r._id.equals(b._id)&&r.at>=b.lastSuccess)).filter(b=>!active.some(i=>i.equals(b._id)) && published.some(i=>i.equals(b._id)))
    .map(b=>({id:b._id,name:b.name,updated:b.updatedAt}));
  const revision = state?.revision || 0;
  const fingerprint = createHash("sha256").update(JSON.stringify([revision,paused,tasks])).digest("hex");
  return {paused,revision,tasks,fingerprint};
}
async function restore(fingerprint, actor) {
  if (!actor || !fingerprint) throw stale();
  return mongoose.connection.transaction(async session=>{
    const review = await plan(session);
    if(review.paused || fingerprint!==review.fingerprint || !review.tasks.length) throw stale();
    await automation.checkpoint("catalogue",review,session);
    const at = new Date();
    const brands = review.tasks.map(t=>t.id);
    for(const _id of brands) {
      const source = await Connection.findById(_id).session(session).lean();
      if (!await require("./dispatch").restore(source,at,session)) throw stale();
    }
    await Audit.create([{actor,at,brands,revision:review.revision}],{session});
    return {changed:brands.length,at};
  });
}
module.exports = { plan,restore,Audit };
