const mongoose = require("mongoose");
const { Schema } = mongoose;
function model(name, fields, indexes = []) {
  const schema = new Schema(fields, { timestamps: true, versionKey: false });
  for (const [keys, options] of indexes) schema.index(keys, options);
  return mongoose.model("Reminder" + name, schema);
}
const ttl = [{ expires: 1 }, { expireAfterSeconds: 0 }];
const row = {
  _id: false,
  id: String,
  size: String,
  colour: String,
  quantity: Number,
};
module.exports = {
  Future: model(
    "Future",
    {
      _id: String,
      channel: String,
      contact: String,
      contactKey: String,
      scope: String,
      wording: String,
      verifiedAt: Date,
      consentedAt: Date,
      expires: Date,
    },
    [[{ contactKey: 1 }, {}], ttl],
  ),
  Preference: model(
    "Preference",
    {
      _id: String,
      channel: String,
      contact: String,
      contactKey: String,
      scope: String,
      wording: String,
      consentedAt: Date,
      verifiedAt: Date,
      enabled: Boolean,
      product: String,
      scopedCart: [String],
      cart: [row],
      view: row,
      removed: [String],
      removedVariants: [String],
      due: Date,
      lastAction: Date,
      started: Date,
      status: String,
      version: { type: Number, default: 0 },
      events: [String],
      expires: Date,
    },
    [[{ status: 1, due: 1 }, {}], [{ contactKey: 1 }, {}], ttl],
  ),
  Challenge: model(
    "Challenge",
    {
      _id: String,
      owner: String,
      channel: String,
      contact: String,
      contactKey: String,
      code: String,
      tries: Number,
      scope: String,
      view: row,
      cart: [row],
      wording: String,
      expires: Date,
    },
    [ttl],
  ),
  Receipt: model(
    "Receipt",
    {
      _id: String,
      owner: String,
      contactKey: String,
      channel: String,
      kind: String,
      status: String,
      reason: String,
      configuration: String,
      providerId: String,
      nextCheck: Date,
      expires: Date,
    },
    [
      [{ owner: 1, createdAt: -1 }, {}],
      [{ providerId: 1 }, { sparse: true }],
      ttl,
    ],
  ),
  Cap: model("Cap", { _id: String, expires: Date }, [ttl]),
  Link: model(
    "Link",
    {
      _id: String,
      owner: String,
      contactKey: String,
      kind: String,
      items: [row],
      expires: Date,
    },
    [ttl],
  ),
  Config: model("Config", {
    _id: String,
    delay: { type: Number, default: 60 },
    paused: { type: Boolean, default: false },
    dryRun: { type: Boolean, default: true },
    emailConfiguration: String,
    waConfiguration: String,
    testedEmail: Date,
    testedWhatsApp: Date,
  }),
};
