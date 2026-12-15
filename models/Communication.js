"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;
function model(name, fields, indexes = []) {
  const schema = new Schema(fields, { versionKey: false, strict: "throw" });
  for (const [keys, options] of indexes) schema.index(keys, options);
  return mongoose.models[name] || mongoose.model(name, schema);
}
const expiry = { type: Date, expires: 0 };
const Preference = model("MessagePreference", {
  _id: String,
  founder: Boolean, orders: Boolean, payments: Boolean, delivery: Boolean, returns: Boolean,
  stock: Boolean, offers: Boolean, cart: Boolean, push: Boolean,
  language: String, quietStart: Number, quietEnd: Number,
  since: Schema.Types.Mixed,
  revision: Number, decidedAt: Date,
  changes: [{ _id: false, at: Date, version: Number, choices: Schema.Types.Mixed }],
  cartUpdated: Date, cartDue: Date, productIds: [String], lastPromotion: Date,
  expires: expiry,
}, [[{ cartDue: 1 }, { sparse: true }]]);
const Message = model("CustomerMessage", {
  owner: String, event: { type: String, unique: true },
  topic: String, code: String, url: String, createdAt: Date, read: Boolean,
  deleted: Boolean, expires: expiry,
}, [[{ owner: 1, deleted: 1, _id: -1 }], [{owner: 1, deleted: 1, read: 1}]]);
const Device = model("MessageDevice", {
  _id: String, owner: String, encrypted: String, createdAt: Date, expires: expiry,
}, [[{ owner: 1 }]]);
const Dispatch = model("MessageDispatch", {
  _id: String, owner: String, topic: String, device: String, message: Schema.Types.ObjectId,
  status: String, due: Date, token: String, tries: Number, expires: expiry,
}, [[{status: 1, due: 1}], [{owner: 1, topic: 1, status: 1}]]);
const Watch = model("MessageWatch", {
  _id: String, owner: String, topic: String, productId: String, colour: String, size: String,
  createdAt: Date, due: Date, price: Number, available: Boolean, expires: expiry,
}, [[{owner: 1, topic: 1}], [{due: 1}]]);
module.exports = { Preference, Message, Device, Dispatch, Watch };
