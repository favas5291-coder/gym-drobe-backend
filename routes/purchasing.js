"use strict";
const router = require("express").Router();
const { protect, adminOnly } = require("../middleware/authMiddleware");
const policy = require("../utils/purchasing/policy");
router.use(
  (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
  protect,
  adminOnly,
);
const handle = (fn) => async (req, res) => {
  try {
    res.json({ success: true, ...(await fn(req)) });
  } catch (error) {
    res
      .status(error.purchaseInput ? 409 : 500)
      .json({
        success: false,
        message: error.purchaseInput
          ? error.message
          : "Purchasing unavailable. Refresh before continuing.",
      });
  }
};
router.get(
  "/",
  handle(() => policy.dashboard()),
);
router.post(
  "/pause",
  handle(async (req) => {
    await policy.pause(req.body?.paused, req.user._id);
    return {
      message: req.body.paused
        ? "New purchases paused. Check outstanding supplier orders."
        : "Automatic processing resumed for new orders.",
    };
  }),
);
router.post(
  "/:id/test",
  handle(async (req) => {
    await policy.test(req.params.id, req.user._id);
    return { message: "Supplier connection verified. No purchase was made." };
  }),
);
router.put(
  "/:id/preference",
  handle(async (req) => {
    await policy.preference(req.params.id, req.body, req.user._id);
    return { message: "Purchasing preference saved." };
  }),
);
router.put(
  "/:id",
  handle(async (req) => {
    await policy.configure(req.params.id, req.body, req.user._id);
    return {
      message: req.body.enabled
        ? "Automatic purchasing enabled for new prepaid orders."
        : "New automatic purchases disabled.",
    };
  }),
);
module.exports = router;
