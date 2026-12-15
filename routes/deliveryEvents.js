"use strict";

const router = require("express").Router();
const { ingest } = require("../utils/purchasing/shipments");

router.post("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const result = await ingest(req.body);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(error.courierStatus || 503).json({ success: false });
  }
});
module.exports = router;
