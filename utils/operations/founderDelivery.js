"use strict";

const { randomUUID, createHash } = require("node:crypto");
const { Preferences, Message } = require("../../models/FounderInbox");
const User = require("../../models/User");
const { sendEmail } = require("../sendEmail");
const { destination } = require("./founderNotes");
const { day } = require("./ledger");
const hash = value => createHash("sha256").update(value).digest("hex");

function available(user) {
  const to = destination(process.env);
  return !!to && user?.isActive === true && user.role === "admin" && user.email === to;
}

async function settings(user) {
  const prefs = await Preferences.findById(user._id).lean();
  const emailAvailable = available(user);
  return {
    emailAvailable,
    emailEnabled: emailAvailable && !!prefs?.emailEnabled && prefs.destinationHash === hash(user.email),
    urgentOnly: prefs?.urgentOnly ?? true,
  };
}

async function save(user, input) {
  if (typeof input?.emailEnabled !== "boolean" || typeof input.urgentOnly !== "boolean" ||
      Object.keys(input).some(k => !["emailEnabled", "urgentOnly"].includes(k))) return 400;
  if (input.emailEnabled && !available(user)) return 403;
  // Bind each grant to a single active administrator and the server-set destination.
  // An opt-out or change of frequency invalidates all existing queued deliveries.
  await Preferences.updateOne({ _id: user._id }, { $set: {
    destinationHash: hash(user.email), since: new Date(), grant: randomUUID(),
    emailEnabled: input.emailEnabled, urgentOnly: input.urgentOnly,
  } }, { upsert: true });
  return 200;
}

async function authorized() {
  const to = destination(process.env);
  if (!to) return null;
  const owner = await User.findOne({ email: to, role: "admin", isActive: true })
    .select("_id").maxTimeMS(4000).lean();
  if (!owner) return null;
  const prefs = await Preferences.findOne({
    _id: owner._id, emailEnabled: true, destinationHash: hash(to),
  }).maxTimeMS(4000).lean();
  return prefs ? { ...prefs, to } : null;
}

function rejected(err) {
  return err?.definite === true || ["EMAIL_AUTH_FAILED", "EMAIL_NOT_CONFIGURED"].includes(err?.code);
}

async function deliver(prefs, now, { store = Message, check = authorized, send = sendEmail } = {}) {
  const rows = await store.find({ delivery: "queued", retryAt: { $lte: now } })
    .sort({ retryAt: 1 }).limit(50).lean();
  if (!rows.length) return 0;
  const keep = rows.filter(row => prefs && row.grant === prefs.grant && now - row.at < day &&
    (!prefs.urgentOnly || row.severity === "urgent"));
  const drop = rows.filter(row => !keep.includes(row));
  if (drop.length) await store.updateMany({
    _id: { $in: drop.map(row => row._id) }, delivery: "queued",
  }, { $set: { delivery: "inbox" } });
  if (!keep.length) return 0;

  // Fence before touching Gmail. A crash or transport timeout leaves an explicit
  // unconfirmed record instead of allowing a second worker to duplicate an email.
  const attempt = randomUUID();
  await store.updateMany({
    _id: { $in: keep.map(row => row._id) }, delivery: "queued", grant: prefs.grant,
  }, { $set: { delivery: "unconfirmed", attempt }, $inc: { attempts: 1 } });
  const filter = {
    _id: { $in: keep.map(row => row._id) }, attempt, delivery: "unconfirmed",
  };
  const batch = await store.find(filter).lean();
  if (!batch.length) return 0;
  const current = await check();
  if (current?.grant !== prefs.grant || current?.to !== prefs.to) {
    await store.updateMany(filter, { $set: { delivery: "inbox" } });
    return 0;
  }
  try {
    await send({
      to: current.to,
      subject: batch.length === 1 ? "GymDrobe · " + batch[0].title :
        "GymDrobe · " + batch.length + " operations updates",
      text: batch.map(row => row.title + "\n" + row.body).join("\n\n") +
        "\n\nReview all updates\nhttps://www.gymdrobe.com/admin/operations",
    });
  } catch (err) {
    if (rejected(err)) {
      await store.bulkWrite(batch.map(row => ({ updateOne: {
        filter: { _id: row._id, attempt, delivery: "unconfirmed" },
        update: { $set: row.attempts >= 3 ? { delivery: "failed" } :
          { delivery: "queued", retryAt: new Date(+now + 60000 * 5 ** row.attempts) } },
      } })));
    }
    throw Error("Founder email delivery could not be confirmed");
  }
  await store.updateMany(filter, { $set: { delivery: "sent" } });
  return batch.length;
}

module.exports = { hash, settings, save, authorized, deliver };
