"use strict";

const express = require("express");
const { protect } = require("../middleware/authMiddleware");
const { registration, bindingInput } = require("../utils/communications/nativeDomain");
const native = require("../utils/communications/native");

module.exports = function nativeNotificationRoutes({ auth = protect, service = native, parse = registration } = {}) {
  const router = express.Router();
  const buckets = new Map();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store").set("Pragma", "no-cache");
    next();
  });
  router.use(auth);
  router.use((req, res, next) => {
    // Revocation must remain available even when delivery or registration stops.
    if (req.method === "DELETE") return next();
    const now = Date.now();
    const id = String(req.user._id);
    for (const [key, value] of buckets) if (value.until <= now) buckets.delete(key);
    if (!buckets.has(id) && buckets.size >= 10000) return res.status(503).json({ success: false });
    const bucket = buckets.get(id) || { until: now + 60000, count: 0 };
    buckets.set(id, bucket);
    if (++bucket.count > 30) return res.status(429).set("Retry-After", "60").json({ success: false });
    next();
  });
  const handle = work => async (req, res) => {
    if (Buffer.byteLength(JSON.stringify(req.body || {})) > 8192) return res.status(413).json({ success: false });
    try {
      await work(req, res);
    } catch (error) {
      res.status(error.notification ? error.status : 503).json({
        success: false,
        message: error.notification ? error.message : "Notification settings could not be saved. Please retry.",
      });
    }
  };

  router.get("/", handle(async (req, res) => {
    const { platform, environment } = req.query;
    const available = service.available(platform, environment);
    const devices = available ? await service.devices(req.user._id, req.user.authVersion || 0) : [];
    res.json({ success: true, available, devices });
  }));
  router.post("/", handle(async (req, res) => {
    const { platform, environment } = req.body || {};
    if (!service.available(platform, environment)) return res.status(503).json({
      success: false, message: "Order notifications are not available for this device.",
    });
    const row = parse(req.body);
    row.authVersion = req.user.authVersion || 0;
    const saved = await service.register(req.user._id, row);
    res.json({ success: true, device: saved._id, binding: saved.binding, enabled: true, expiresAt: saved.expiresAt });
  }));
  router.delete("/", handle(async (req, res) => {
    await service.disable(req.user._id, bindingInput(req.body));
    res.json({ success: true, enabled: false });
  }));
  return router;
};
