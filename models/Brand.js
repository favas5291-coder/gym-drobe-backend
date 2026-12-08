const mongoose = require("mongoose");
const brand = new mongoose.Schema({
  _id: String,
  website: { type: String, default: "" },
  approved: { type: new mongoose.Schema({
    media: { type: mongoose.Schema.Types.ObjectId, required: true },
    source: { type: String, default: "" },
  }, { _id: false }), default: null },
  revision: { type: Number, default: 0 },
}, { timestamps: true });
module.exports = mongoose.models.Brand || mongoose.model("Brand", brand);
