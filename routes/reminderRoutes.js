const express = require("express");
const crypto = require("node:crypto");
const S = require("../utils/reminders/service");
const { customerAccess } = require("../middleware/customerAccess");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const owner = (req) =>
  req.user?._id ? "u:" + req.user._id : "g:" + req.guestSession._id;
const wrap = (fn) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json(await fn(req));
  } catch (e) {
    res.status(e.status || 503).json({
      message: e.status ? e.message : "Shopping reminder service unavailable.",
    });
  }
};
// Keep reminder throttling independent of guest checkout and essential order requests.
const limits = new Map();
function reminderLimit(req, res, next) {
  const now = Date.now(),
    ip = req.ip || "unknown";
  if (limits.size >= 10000) {
    for (const [key, val] of limits) if (val.until <= now) limits.delete(key);
  }
  let row = limits.get(ip);
  if (!row || row.until <= now) {
    if (!row && limits.size >= 10000) return res.sendStatus(429);
    row = { until: now + 60000, count: 0 };
    limits.set(ip, row);
  }
  if (++row.count > 60)
    return res
      .status(429)
      .json({ message: "Please try reminders again in a minute." });
  next();
}
const router = express.Router();
router.get(
  "/availability",
  wrap(async () => {
    const config = await S.M.Config.findById("store").lean();
    return {
      delay: config?.delay || 60,
      liveEnabled:
        !!config &&
        !config.paused &&
        !config.dryRun &&
        S.enabled() &&
        S.liveGate() &&
        ["email", "whatsapp"].some((c) => S.provider.tested(config, c)),
    };
  }),
);
router.get(
  "/preference",
  customerAccess,
  wrap(async (req) => {
    const r = await S.M.Preference.findById(owner(req)).select(
      "enabled channel scope",
    );
    if (r?.enabled)
      return { enabled: true, channel: r.channel, scope: r.scope };
    const future = await S.M.Future.findOne({
      _id: owner(req),
      expires: { $gt: new Date() },
    }).select("channel");
    return {
      enabled: !!future,
      channel: future?.channel,
      scope: future ? "future" : undefined,
    };
  }),
);
router.post(
  "/challenge",
  reminderLimit,
  customerAccess,
  wrap((req) => S.challenge(owner(req), req.body)),
);
router.post(
  "/verify",
  reminderLimit,
  customerAccess,
  wrap((req) => S.verify(owner(req), req.body)),
);
router.post(
  "/activity",
  customerAccess,
  wrap(async (req) => {
    await S.activity(owner(req), req.body);
    return {};
  }),
);
router.post(
  "/stop",
  customerAccess,
  wrap(async (req) => {
    await S.stop({ _id: owner(req) }, "Customer opted out");
    return {};
  }),
);
router.post(
  "/link",
  reminderLimit,
  wrap((req) => S.redeem(req.body.token, req.body.confirm === true)),
);
router.use("/admin", protect, adminOnly);
router.get(
  "/admin",
  wrap(async () => {
    const config = await S.cfg();
    const [email, whatsapp] = await Promise.all(
      ["email", "whatsapp"].map((c) => S.provider.status(c)),
    );
    const [counts, recent, pending] = await Promise.all([
      S.M.Receipt.aggregate([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      S.M.Receipt.find()
        .sort({ createdAt: -1 })
        .limit(25)
        .select("status channel reason createdAt"),
      S.M.Preference.countDocuments({ status: "scheduled", enabled: true }),
    ]);
    return {
      config,
      channels: { email, whatsapp },
      counts,
      recent,
      pending,
      liveAllowed: S.liveGate(),
      keyReady: S.enabled(),
    };
  }),
);
router.patch(
  "/admin",
  wrap(async (req) => {
    const b = req.body,
      changes = {};
    if (b.delay !== undefined) {
      if (!Number.isInteger(b.delay) || b.delay < 1 || b.delay > 1440)
        throw S.bad("Choose 1 to 1440 minutes.");
      changes.delay = b.delay;
    }
    for (const k of ["paused", "dryRun"])
      if (typeof b[k] === "boolean") changes[k] = b[k];
    if (changes.dryRun === false) {
      const config = await S.cfg();
      if (
        !S.enabled() ||
        !S.liveGate() ||
        !["email", "whatsapp"].some((c) => S.provider.tested(config, c))
      )
        throw S.bad(
          "Confirm a test delivery and opt-out, and enable the deployment gate first.",
        );
      for (const [c, k] of [
        ["email", "testedEmail"],
        ["whatsapp", "testedWhatsApp"],
      ])
        if (
          config[k] &&
          (!S.provider.tested(config, c) || !(await S.provider.status(c)).ready)
        )
          throw S.bad("Reverify the sender and templates first.");
    }
    await S.M.Config.updateOne(
      { _id: "store" },
      { $set: changes },
      { upsert: true },
    );
    return {};
  }),
);
router.post(
  "/admin/test",
  reminderLimit,
  wrap(async (req) => {
    const { channel } = req.body,
      to = S.contact(channel, req.body.contact);
    if (!S.allowedTest(to)) throw S.bad("Use a designated test contact.", 403);
    if (!(await S.provider.status(channel)).ready)
      throw S.bad("Verify the provider first.");
    const id = crypto.randomUUID(),
      token = crypto.randomBytes(32).toString("base64url");
    await S.M.Link.create({
      _id: crypto.createHash("sha256").update(token).digest("hex"),
      owner: "test:" + id,
      kind: "stop",
      contactKey: S.digest(channel + ":" + to),
      expires: new Date(Date.now() + S.DAY),
    });
    const rec = S.receipt(
      "test:" + id,
      channel,
      "testing",
      "Designated test send",
      new Date(),
      { contactKey: S.digest(channel + ":" + to) },
    );
    rec._id = id;
    rec.configuration = S.provider.fingerprint(channel);
    await S.M.Receipt.create(rec);
    try {
      const providerId = await S.provider.send({
        channel,
        to,
        kind: "cart",
        url: "https://www.gymdrobe.com/cart",
        unsubscribe: "https://www.gymdrobe.com/shopping-reminder#" + token,
        id,
      });
      await S.M.Receipt.updateOne(
        { _id: id, status: "testing" },
        {
          $set: {
            status: "sent",
            providerId,
            reason: "Designated test accepted",
          },
        },
      );
    } catch {
      await S.M.Receipt.updateOne(
        { _id: id, status: "testing" },
        { $set: { status: "unknown", reason: "Test acceptance unknown" } },
      );
      throw S.bad("Check provider status before another test.", 502);
    }
    return { id };
  }),
);
router.post(
  "/admin/confirm-test",
  wrap(async (req) => {
    const { id } = req.body;
    const r = await S.M.Receipt.findOne({
      _id: id,
      owner: "test:" + id,
      status: { $in: ["sent", "delivered"] },
    });
    if (
      !r ||
      r.configuration !== S.provider.fingerprint(r.channel) ||
      req.body.received !== true ||
      !(await S.M.Receipt.exists({
        contactKey: r.contactKey,
        reason: "Test opt-out confirmed",
        createdAt: { $gte: r.createdAt },
      }))
    )
      throw S.bad(
        "Confirm receipt and use the test unsubscribe link or reply STOP first.",
      );
    await S.M.Config.updateOne(
      { _id: "store" },
      {
        $set: {
          [r.channel === "email" ? "emailConfiguration" : "waConfiguration"]:
            r.configuration,
          [r.channel === "email" ? "testedEmail" : "testedWhatsApp"]:
            new Date(),
        },
      },
    );
    return {};
  }),
);
function webhook(app) {
  app.get("/api/reminder-events", (req, res) => {
    const key = process.env.REMINDER_WA_WEBHOOK_TOKEN;
    if (
      !key ||
      req.query["hub.mode"] !== "subscribe" ||
      req.query["hub.verify_token"] !== key
    )
      return res.sendStatus(403);
    res.type("text").send(String(req.query["hub.challenge"]));
  });
  app.post(
    "/api/reminder-events",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res) => {
      if (!S.provider.signature(req.body, req.get("X-Hub-Signature-256")))
        return res.sendStatus(401);
      try {
        for (const e of JSON.parse(req.body).entry || [])
          for (const c of e.changes || []) {
            const v = c.value;
            if (
              !process.env.REMINDER_WA_PHONE_ID ||
              v.metadata?.phone_number_id !== process.env.REMINDER_WA_PHONE_ID
            )
              continue;
            for (const msg of v.messages || [])
              if (/^stop$/i.test(msg.text?.body?.trim() || "")) {
                const contactKey = S.digest("whatsapp:+" + msg.from);
                if (typeof msg.id !== "string" || !msg.id) continue;
                await S.stop(
                  { contactKey },
                  "Customer opted out",
                  new Date(),
                  msg.id,
                );
                if (S.allowedTest("+" + msg.from))
                  await S.M.Receipt.updateOne(
                    { _id: "stop:" + msg.id },
                    {
                      $setOnInsert: {
                        ...S.receipt(
                          "test",
                          "whatsapp",
                          "cancelled",
                          "Test opt-out confirmed",
                          new Date(),
                          { contactKey },
                        ),
                        _id: "stop:" + msg.id,
                      },
                    },
                    { upsert: true },
                  );
              }
            for (const st of v.statuses || []) {
              if (
                !["sent", "delivered", "read", "failed"].includes(st.status) ||
                typeof st.id !== "string"
              )
                continue;
              const status = st.status === "read" ? "delivered" : st.status;
              await S.M.Receipt.updateOne(
                {
                  channel: "whatsapp",
                  status: { $nin: ["delivered", "failed"] },
                  $or: [
                    { providerId: st.id },
                    ...(st.biz_opaque_callback_data
                      ? [{ _id: st.biz_opaque_callback_data }]
                      : []),
                  ],
                },
                {
                  $set: {
                    providerId: st.id,
                    status,
                    reason: "WhatsApp confirmed " + status,
                  },
                },
              );
            }
          }
        res.sendStatus(200);
      } catch {
        res.sendStatus(503);
      }
    },
  );
}
module.exports = { router, webhook };
