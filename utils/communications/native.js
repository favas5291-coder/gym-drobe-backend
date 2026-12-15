"use strict";

const mongoose = require("mongoose");
const crypto = require("node:crypto");
const { Device, Delivery, Guard } = require("../../models/NativeNotification");
const { Preference } = require("../../models/Communication");
const User = require("../../models/User");
const Order = require("../../models/Order");
const { nextSend } = require("./policy");
const { DAY, deliveryFor, payload, registrationUpdate, unseal } = require("./nativeDomain");
const { createProviders } = require("./nativeProviders");

const providers = createProviders();
const conflict = message => Object.assign(new Error(message), { notification: true, status: 409 });
const deadline = 3500;
const scope = (user, input) => ({ _id: input.device, user, binding: input.binding });

async function register(user, input) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const now = new Date();
      await Guard.updateOne({ _id: user }, { $inc: { revision: 1 }, $set: { touchedAt: now } }, { upsert: true, session });
      const current = await Device.findById(input._id).session(session).lean();
      const row = registrationUpdate(current, input, user);
      const other = await Device.findOne({ tokenHash: row.tokenHash, _id: { $ne: row._id } }).session(session).lean();
      if (other && (input.refresh || +other.bindingIssuedAt >= +row.bindingIssuedAt)) {
        throw conflict("Another sign-in changed this device. Choose order updates again.");
      }
      const count = await Device.countDocuments({ user, enabled: true, expiresAt: { $gt: now },
        _id: { $ne: row._id }, tokenHash: { $ne: row.tokenHash } }).session(session);
      if (count >= 20) throw conflict("Turn off updates on an older device before adding another.");
      if (other) await Device.deleteOne({ _id: other._id }, { session });
      const { _id, ...values } = row;
      await Device.updateOne({ _id }, { $set: { ...values, user } }, { session, upsert: true, runValidators: true });
      return { _id, binding: row.binding, expiresAt: row.expiresAt };
    }, { maxCommitTimeMS: 8000 });
  } finally {
    await session.endSession();
  }
}

async function disable(user, input) {
  await Device.updateOne(scope(user, input), { $set: { enabled: false }, $unset: { tokenCipher: 1 } });
  await Delivery.updateMany({ user, ...input, state: { $in: ["pending", "leased"] } },
    { $set: { state: "cancelled", code: "DEVICE_DISABLED" } });
}

const devices = (user, authVersion) => Device.find({ user, authVersion, enabled: true, expiresAt: { $gt: new Date() } })
  .select("_id binding platform environment enabled expiresAt").limit(20).lean();

// The existing communications scanner supplies durable, non-demo order events.
// Client requests can only register or revoke the caller's device.
async function enqueue(event, now = new Date()) {
  if (!providers.available() || !["orders", "payments", "delivery", "returns"].includes(event.topic)) return;
  const user = /^u:([a-f\d]{24})$/i.exec(event.owner)?.[1];
  const order = /^\/orders\/([a-f\d]{24})$/i.exec(event.url)?.[1];
  const at = +new Date(event.at);
  if (!user || !order || !event.key || !event.code || !Number.isFinite(at) || at > +now || at <= +now - DAY) return;
  const targets = await Device.find({ user, enabled: true, consentAt: { $lt: event.at }, expiresAt: { $gt: now } })
    .limit(20).maxTimeMS(deadline).lean();
  for (const device of targets) {
    if (!providers.available(device.platform, device.environment)) continue;
    const row = deliveryFor({ _id: order, user }, { kind: event.code, key: event.key, at }, device, +now);
    if (row) await Delivery.updateOne({ _id: row._id }, { $setOnInsert: row },
      { upsert: true, runValidators: true, maxTimeMS: deadline });
  }
}

async function finish(row, result, now) {
  const attempts = row.attempts + (result.started ? 1 : 0);
  const exhausted = result.state === "pending" && attempts >= 5;
  const state = exhausted ? "failed" : result.state;
  const code = exhausted ? "RETRY_LIMIT" : result.code;
  const nextAttemptAt = result.defer || new Date(+now + Math.min(3600000, 60000 * 2 ** attempts));
  await Delivery.updateOne({ _id: row._id, claim: row.claim, state: result.started ? "sending" : "leased" }, {
    $set: { state, code, nextAttemptAt },
    $push: { history: { $each: [{ at: now, state, code }], $slice: -10 } },
  }, { maxTimeMS: deadline });
  if (result.invalidate) await Device.updateOne({ ...scope(row.user, row), tokenHash: result.tokenHash },
    { $set: { enabled: false }, $unset: { tokenCipher: 1 } }, { maxTimeMS: deadline });
  return state;
}

async function drainOne(now) {
  const row = await Delivery.findOneAndUpdate({
    state: "pending", attempts: { $lt: 5 }, nextAttemptAt: { $lte: now }, expiresAt: { $gt: now },
  }, {
    $set: { state: "leased", claim: crypto.randomUUID(), leaseUntil: new Date(+now + 60000) },
  }, { sort: { nextAttemptAt: 1 }, new: true, maxTimeMS: deadline }).lean();
  if (!row) return;
  const [account, order, preference, device] = await Promise.all([
    User.findOne({ _id: row.user, isActive: { $ne: false } }).select("_id +authVersion").maxTimeMS(deadline).lean(),
    Order.exists({ _id: row.order, user: row.user, "metadata.demo": { $ne: true } }).maxTimeMS(deadline),
    Preference.findById("u:" + row.user).select("language quietStart quietEnd").maxTimeMS(deadline).lean(),
    Device.findOne({ ...scope(row.user, row), enabled: true, expiresAt: { $gt: now }, consentAt: { $lt: row.sourceAt } })
      .select("+tokenCipher").maxTimeMS(deadline).lean(),
  ]);
  if (!account || !order || !device || device.authVersion !== (account.authVersion || 0) ||
      !providers.available(device.platform, device.environment) || +row.sourceAt <= +now - DAY) {
    return finish(row, { state: "cancelled", code: "BINDING_UNAVAILABLE" }, now);
  }
  const when = nextSend(preference || {}, now);
  if (+when > +now) return finish(row, { state: "pending", code: "QUIET_HOURS", defer: when }, now);

  let token, message;
  try {
    token = unseal(device.tokenCipher, device._id);
    message = payload(row, preference?.language);
  } catch {
    return finish(row, { state: "failed", code: "TOKEN_UNREADABLE" }, now);
  }
  // Cancellation and worker takeover both invalidate this conditional write.
  const saved = await Delivery.updateOne({ _id: row._id, state: "leased", claim: row.claim },
    { $set: { state: "sending" }, $inc: { attempts: 1 } }, { maxTimeMS: deadline });
  if (!saved.modifiedCount) return;
  let result;
  try {
    const active = await Device.exists({ ...scope(row.user, row), enabled: true, tokenHash: device.tokenHash })
      .maxTimeMS(deadline);
    result = active ? await providers.send(device, token, message) : { state: "cancelled", code: "BINDING_CHANGED" };
  } catch {
    result = { state: "uncertain", code: "PROVIDER_CONNECTION" };
  }
  return finish(row, { ...result, started: true, tokenHash: device.tokenHash }, now);
}

async function drain(now = new Date()) {
  if (!providers.available()) return;
  // A process crash after submission can be ambiguous. Never automatically replay it.
  const [uncertain] = await Promise.all([
    Delivery.updateMany({ state: "sending", leaseUntil: { $lte: now } },
      { $set: { state: "uncertain", code: "SEND_INTERRUPTED" } }, { maxTimeMS: deadline }),
    Delivery.updateMany({ state: "leased", leaseUntil: { $lte: now } },
      { $set: { state: "pending", code: "LEASE_RECOVERED" } }, { maxTimeMS: deadline }),
  ]);
  const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => drainOne(now)));
  if (uncertain.modifiedCount || outcomes.some(o => o.status === "rejected" || ["failed", "uncertain"].includes(o.value))) {
    throw Error("NATIVE_ORDER_DELIVERY_REVIEW");
  }
}

module.exports = { available: providers.available, devices, register, disable, enqueue, drain };
