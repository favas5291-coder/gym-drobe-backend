"use strict";

const router = require("express").Router();
const { Message } = require("../models/FounderInbox");
const { Lease } = require("../models/Operations");
const delivery = require("../utils/operations/founderDelivery");
const validId = value => typeof value === "string" && /^[0-9a-f]{24}$/.test(value);

function endpoint(handle) {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (req.user?.role !== "admin" || req.user.isActive === false)
      return res.status(403).json({ success: false, message: "Admin access required." });
    try {
      await handle(req, res);
    } catch {
      res.status(503).json({ success: false, message: "Founder inbox is temporarily unavailable." });
    }
  };
}

router.get("/", endpoint(async (req, res) => {
  const { limit = "25", before } = req.query;
  if (typeof limit !== "string" || !/^([1-9]|[1-4][0-9]|50)$/.test(limit) ||
      (before !== undefined && !validId(before))) {
    return res.status(400).json({ success: false, message: "Choose a valid inbox page." });
  }
  const me = req.user._id;
  const [rows, unread, settings, lease] = await Promise.all([
    Message.find(before ? { _id: { $lt: before } } : {})
      .select("at severity title body path readBy delivery").sort({ _id: -1 })
      .limit(Number(limit) + 1).maxTimeMS(4000).lean(),
    Message.countDocuments({ readBy: { $ne: me } }).maxTimeMS(4000),
    delivery.settings(req.user),
    Lease.findById("founder").select("lastWork errorAt").lean(),
  ]);
  const more = rows.length > Number(limit);
  if (more) rows.pop();
  const messages = rows.map(({ _id, readBy, ...row }) => ({
    ...row, id: _id, read: !!readBy?.some(id => String(id) === String(me)),
  }));
  res.json({
    success: true, messages, unread, settings,
    nextBefore: more ? rows.at(-1)._id : null,
    health: { lastSuccess: lease?.lastWork || null, lastError: lease?.errorAt || null },
  });
}));

router.post("/settings", endpoint(async (req, res) => {
  const status = await delivery.save(req.user, req.body);
  if (status !== 200) return res.status(status).json({
    success: false, message: status === 403 ? "Only the configured admin mailbox can opt in." :
      "Check the email preferences.",
  });
  res.json({ success: true, settings: await delivery.settings(req.user) });
}));

router.post("/read", endpoint(async (req, res) => {
  const { id, all } = req.body || {};
  if (Object.keys(req.body || {}).length !== 1 || (!validId(id) && all !== true))
    return res.status(400).json({ success: false, message: "Choose a valid message." });
  const me = req.user._id;
  await Message.updateMany(all ? { readBy: { $ne: me } } : { _id: id },
    { $addToSet: { readBy: me } });
  res.json({ success: true });
}));

module.exports = router;
