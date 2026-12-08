const express = require("express");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const logos = require("../utils/brandLogos");
const { brandKey } = require("../utils/brandIdentity");

function createBrandRouter({ service = logos, authenticate = protect, authorize = adminOnly } = {}) {
  const router = express.Router();

  const handle = callback => async (req, res) => {
    try {
      const result = await callback(req, res);
      if (!res.headersSent) res.json({ success: true, ...result });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ success: false, message: error.status ? error.message : "Brand artwork is temporarily unavailable." });
    }
  };

  router.get("/", handle(async (req,res) => {
    res.set("Cache-Control", "no-cache");
    return { brands: await service.catalogueBrands() };
  }));
  router.get("/:key/logo/:id", handle(async (req,res) => {
    const image = await service.imageFor(brandKey(req.params.key), req.params.id);
    res.type("image/webp").set("X-Content-Type-Options","nosniff").set("Cache-Control","public, max-age=86400, immutable").send(image);
  }));
  router.use("/admin", authenticate, authorize);
  router.get("/admin", handle(async () => ({ brands: await service.catalogueBrands(true) })));
  router.post("/admin/discover", handle(async req => ({ candidates: await require("../utils/brandLogoSources").discover(req.body.website) })));
  router.post("/admin/:key/save", handle(async req => { await service.saveBrand(brandKey(req.params.key), req.body, req.user); }));
  return router;
}

module.exports = createBrandRouter;
