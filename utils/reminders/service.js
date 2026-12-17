const crypto = require("node:crypto");
const mongoose = require("mongoose");
const M = require("../../models/ShoppingReminder");
const Product = require("../../models/Product");
const Order = require("../../models/Order");
const { getVariantStock } = require("../orderInventory");
const provider = require("./provider");
const DAY = 86400000;
const SITE = "https://www.gymdrobe.com";
const wording = {
  future: "Send me future automatic shopping reminders through this channel.",
  cart: "Remind me once about this cart.",
  product: "Remind me once about this product.",
};
const bad = (message, status = 400) =>
  Object.assign(Error(message), { status });
function key() {
  const secret = process.env.REMINDER_SECRET;
  if (!/^[a-f0-9]{64}$/i.test(secret || ""))
    throw bad("Shopping reminders are being configured.", 503);
  return Buffer.from(secret, "hex");
}
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex");
const digest = (s) =>
  crypto.createHmac("sha256", key()).update(s).digest("hex");
function seal(value) {
  const iv = crypto.randomBytes(12),
    c = crypto.createCipheriv("aes-256-gcm", key(), iv),
    data = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}
function open(value) {
  const b = Buffer.from(value, "base64"),
    c = crypto.createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
  c.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([c.update(b.subarray(28)), c.final()]).toString();
}
function contact(channel, value) {
  const v = String(value || "").trim();
  if (
    channel === "email" &&
    v.length <= 254 &&
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v)
  )
    return v.toLowerCase();
  if (channel === "whatsapp") {
    const n = v.replace(/[\s()-]/g, "");
    if (/^\+[1-9]\d{7,14}$/.test(n)) return n;
  }
  throw bad("Enter a valid email or international WhatsApp number.");
}
function line(v) {
  if (
    !v ||
    !/^[a-f0-9]{24}$/i.test(v.id) ||
    ![v.size, v.colour].every(
      (x) => x == null || (typeof x === "string" && x.length <= 80),
    )
  )
    throw bad("Invalid product selection.");
  const q = Number(v.quantity ?? 1);
  if (!Number.isInteger(q) || q < 1 || q > 999) throw bad("Invalid quantity.");
  return {
    id: v.id.toLowerCase(),
    size: v.size || "",
    colour: v.colour || "",
    quantity: q,
  };
}
const variantKey = (x) => JSON.stringify([x.id, x.size || "", x.colour || ""]);
function lines(v) {
  if (!Array.isArray(v) || v.length > 100) throw bad("Invalid cart.");
  return v.map(line);
}
const tx = (fn) => mongoose.connection.transaction(fn);
async function cfg() {
  const saved = await M.Config.findById("store");
  if (saved) return saved;
  return M.Config.findOneAndUpdate(
    { _id: "store" },
    { $setOnInsert: { _id: "store" } },
    { upsert: true, returnDocument: "after" },
  );
}
const receipt = (owner, channel, status, reason, now, extra = {}) => ({
  _id: crypto.randomUUID(),
  owner,
  channel,
  status,
  reason,
  expires: new Date(+now + 30 * DAY),
  ...extra,
});
async function audit(row, session) {
  await M.Receipt.create([row], { session });
}
const expiry = (now, days) => new Date(+now + days * DAY);
function allowedTest(to) {
  return (process.env.REMINDER_TEST_CONTACTS || "")
    .split(",")
    .some((t) => t.trim().toLowerCase() === to.toLowerCase());
}
const liveGate = () => process.env.REMINDER_LIVE_ALLOWED === "true";
function enabled() {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}
async function challenge(owner, b, now = new Date(), p = provider) {
  const to = contact(b.channel, b.contact),
    scope = b.scope;
  if (!Object.hasOwn(wording, scope)) throw bad("Choose a reminder scope.");
  const cart = lines(b.cart || []),
    view = b.view ? line(b.view) : null;
  if (
    (scope === "product" && !view) ||
    (scope === "cart" && !cart.length) ||
    (!view && !cart.length)
  )
    throw bad("Choose a product or a populated cart.");
  const config = await cfg();
  if (
    config.paused ||
    (!allowedTest(to) &&
      (config.dryRun || !liveGate() || !provider.tested(config, b.channel)))
  )
    throw bad("Shopping reminders are not accepting new contacts yet.", 503);
  if (!(await p.status(b.channel)).ready)
    throw bad("This channel is not verified yet.", 503);
  const contactKey = digest(b.channel + ":" + to);
  const id = crypto.randomUUID(),
    code = String(crypto.randomInt(100000, 1000000));
  // Per-owner and per-recipient slots prevent verification-code flooding across sessions.
  await tx(async (s) => {
    await claim(["otp:" + owner, "otp:" + contactKey], now, 60000, s);
    await M.Challenge.create(
      [
        {
          _id: id,
          owner,
          channel: b.channel,
          contact: seal(to),
          contactKey,
          scope,
          view,
          cart,
          wording: wording[scope],
          code: digest(id + code),
          tries: 0,
          expires: expiry(now, 10 / 1440),
        },
      ],
      { session: s },
    );
  });
  await p.send({ channel: b.channel, to, kind: "verification", code, id });
  return { id };
}
async function verify(owner, b, now = new Date()) {
  const c = await M.Challenge.findOneAndUpdate(
    { _id: b.id, owner, expires: { $gt: now }, tries: { $lt: 5 } },
    { $inc: { tries: 1 } },
    { returnDocument: "after" },
  );
  if (
    !c ||
    !crypto.timingSafeEqual(
      Buffer.from(c.code),
      Buffer.from(digest(c._id + String(b.code))),
    )
  )
    throw bad("Invalid or expired verification code.");
  const config = await cfg();
  await tx(async (s) => {
    if (
      !(await M.Challenge.deleteOne({ _id: c.id, owner }, { session: s }))
        .deletedCount
    )
      throw bad("Code already used.");
    if (c.scope === "future")
      await M.Future.updateOne(
        { _id: owner },
        {
          $set: {
            channel: c.channel,
            contact: c.contact,
            contactKey: c.contactKey,
            scope: "future",
            wording: c.wording,
            consentedAt: now,
            verifiedAt: now,
            expires: expiry(now, 365),
          },
        },
        { session: s, upsert: true },
      );
    await M.Preference.findOneAndUpdate(
      { _id: owner },
      {
        $set: {
          enabled: true,
          channel: c.channel,
          contact: c.contact,
          contactKey: c.contactKey,
          scope: c.scope,
          wording: c.wording,
          verifiedAt: now,
          consentedAt: now,
          cart: c.cart,
          scopedCart: c.cart.map((x) => x.id),
          view: c.view,
          product: c.view?.id || "",
          due: new Date(+now + config.delay * 60000),
          lastAction: now,
          started: now,
          status: "scheduled",
          removed: [],
          removedVariants: [],
          events: [],
          expires: expiry(now, 30),
        },
        $inc: { version: 1 },
      },
      { upsert: true, session: s },
    );
    await audit(
      receipt(owner, c.channel, "scheduled", c.wording, now, {
        contactKey: c.contactKey,
      }),
      s,
    );
  });
  return { enabled: true };
}
async function activity(owner, b, now = new Date()) {
  if (
    !/^[a-zA-Z0-9-]{8,80}$/.test(b.event || "") ||
    !["view", "cart", "checkout"].includes(b.kind)
  )
    throw bad("Invalid activity.");

  const config = await cfg();
  await tx(async (s) => {
    let r = await M.Preference.findById(owner).session(s);
    if (r?.events?.includes(b.event)) return;
    if (!r?.enabled || r.expires <= now) {
      const future = await M.Future.findOne({
        _id: owner,
        expires: { $gt: now },
      })
        .session(s)
        .lean();
      if (!future) return;
      if (!r) r = new M.Preference({ _id: owner });
      for (const field of [
        "channel",
        "contact",
        "contactKey",
        "scope",
        "wording",
        "verifiedAt",
        "consentedAt",
        "expires",
      ])
        r[field] = future[field];
      Object.assign(r, {
        enabled: true,
        view: null,
        cart: [],
        product: "",
        removed: [],
        removedVariants: [],
        scopedCart: [],
        status: "ready",
      });
    }
    const delivery = await M.Cap.updateOne(
      { _id: "activity:" + owner + ":" + b.event },
      { $setOnInsert: { expires: expiry(now, 30) } },
      { upsert: true, session: s },
    );
    if (!delivery.upsertedCount) return;
    const view = b.kind === "view" ? line(b.view) : null,
      cart = b.kind !== "view" ? lines(b.cart) : null;
    if (cart) {
      const cartIds = new Set(cart.map((x) => x.id)),
        kept = new Set(cart.map(variantKey));
      r.removedVariants = [
        ...new Set([...r.removedVariants, ...r.cart.map(variantKey)]),
      ]
        .filter((x) => !kept.has(x))
        .slice(-200);
      r.removed = [
        ...new Set([
          ...r.removed,
          ...r.cart.filter((x) => !cartIds.has(x.id)).map((x) => x.id),
          ...lines(b.removed || [])
            .filter((x) => !cartIds.has(x.id))
            .map((x) => x.id),
        ]),
      ]
        .filter((id) => !cartIds.has(id))
        .slice(-200);
      r.cart = cart;
    }
    if (
      view &&
      r.scope !== "cart" &&
      (r.scope === "future" || view.id === r.product)
    )
      r.view = view;
    const active = r.status === "scheduled" || r.status === "checking";
    if (!active) r.started = now;
    r.events = [...r.events.slice(-127), b.event];
    r.lastAction = now;
    r.expires = new Date(
      Math.min(+expiry(now, 30), +expiry(r.consentedAt, 365)),
    );
    r.due = new Date(+now + config.delay * 60000);
    r.status = "scheduled";
    r.version++;
    if (
      (r.scope === "product" && r.removed.includes(r.product)) ||
      (r.scope === "cart" &&
        !r.cart.some((x) => r.scopedCart.includes(x.id))) ||
      (!r.cart.length && (!r.view || r.removed.includes(r.view.id)))
    ) {
      r.status = "cancelled";
      r.due = null;
      if (r.scope !== "future") r.enabled = false;
      await audit(
        receipt(owner, r.channel, "cancelled", "Item removed", now),
        s,
      );
    }
    await r.save({ session: s });
  });
}
async function claim(keys, now, ms, s) {
  if (
    await M.Cap.exists({ _id: { $in: keys }, expires: { $gt: now } }).session(s)
  )
    throw bad("Frequency limit", 429);
  for (const id of [...new Set(keys)].sort()) {
    await M.Cap.updateOne(
      { _id: id },
      { $set: { expires: new Date(+now + ms) } },
      { upsert: true, session: s },
    );
  }
}
function ownerFilter(owner) {
  const [kind, id] = owner.split(":");
  return kind === "u" ? { user: id } : { guestSession: id };
}
async function eligible(items, s, allowUnselected = false) {
  const products = await Product.find({
    _id: { $in: items.map((x) => x.id) },
    isActive: { $ne: false },
  })
    .session(s || null)
    .lean();
  return items.flatMap((x) => {
    const p = products.find((p) => String(p._id) === x.id);
    if (!p) return [];
    const sizes =
      allowUnselected && !x.size && p.sizes?.length
        ? p.sizes
        : [x.size || null];
    const colours =
      allowUnselected && !x.colour && p.colors?.length
        ? p.colors
        : [x.colour || null];
    return sizes.some((size) =>
      colours.some((colour) => getVariantStock(p, size, colour) >= x.quantity),
    )
      ? [
          {
            ...line(x),
            name: p.name,
            priceNote: require("../partner/offers").reminder(p, x),
          },
        ]
      : [];
  });
}
async function link(r, kind, items, now, s) {
  const token = crypto.randomBytes(32).toString("base64url");
  await M.Link.create(
    [
      {
        _id: hash(token),
        owner: r._id,
        contactKey: r.contactKey,
        kind,
        items: items.map(line),
        expires: expiry(now, kind === "stop" ? 30 : 1),
      },
    ],
    { session: s },
  );
  return SITE + "/shopping-reminder#" + token;
}
async function stop(filter, reason, now = new Date(), deliveryId) {
  await tx(async (s) => {
    if (deliveryId) {
      const replay = await M.Cap.updateOne(
        { _id: "stop:" + hash(deliveryId) },
        { $setOnInsert: { expires: expiry(now, 30) } },
        { upsert: true, session: s },
      );
      if (!replay.upsertedCount) return;
    }
    await M.Future.deleteMany(filter, { session: s });
    await M.Challenge.deleteMany(
      filter.contactKey
        ? { contactKey: filter.contactKey }
        : { owner: filter._id },
      { session: s },
    );
    const records = await M.Preference.find({
      ...filter,
      $or: [{ enabled: true }, { status: "sending" }],
    }).session(s);
    for (const r of records) {
      r.enabled = false;
      r.due = null;
      r.version++;
      r.status = "cancelled";
      await r.save({ session: s });
      await audit(receipt(r.id, r.channel, "cancelled", reason, now), s);
    }
  });
}
async function dispatch(now = new Date(), p = provider, maySend = require("../operations/automation").maySend) {
  const config = await cfg();
  if (config.paused) return false;
  const due = await M.Preference.findOne({
    enabled: true,
    status: "scheduled",
    due: { $lte: now },
    expires: { $gt: now },
  })
    .sort({ due: 1 })
    .lean();
  if (!due) return false;
  const real = !config.dryRun && liveGate();
  const ready =
    !real ||
    ((await p.status(due.channel)).ready &&
      provider.tested(config, due.channel));
  let outgoing;
  try {
    await tx(async (s) => {
      outgoing = null;
      const r = await M.Preference.findOne({
        _id: due._id,
        enabled: true,
        version: due.version,
        status: "scheduled",
        due: { $lte: now },
      }).session(s);
      if (!r) return;
      const settings = await M.Config.findById("store").session(s);
      if (settings.paused || settings.dryRun !== config.dryRun) return;
      let reason = "";
      const purchased = await Order.find({
        ...ownerFilter(r.id),
        status: { $nin: ["payment-pending", "cancelled"] },
        "items.product": {
          $in: [...r.cart.map((x) => x.id), ...(r.view ? [r.view.id] : [])],
        },
      })
        .select("createdAt payment.verifiedAt items.product")
        .session(s)
        .lean();
      const ids = new Set(
        purchased.flatMap((o) => o.items.map((i) => String(i.product))),
      );
      const relevant =
        r.scope === "product"
          ? [r.product]
          : [...r.cart.map((x) => x.id), ...(r.view ? [r.view.id] : [])];
      if (
        purchased.some(
          (o) =>
            (o.createdAt >= r.started || o.payment?.verifiedAt >= r.started) &&
            o.items.some((i) => relevant.includes(String(i.product))),
        )
      )
        reason = "Order placed";
      const fits = (x) =>
        !ids.has(x.id) &&
        !r.removed.includes(x.id) &&
        !r.removedVariants.includes(variantKey(x)) &&
        (r.scope !== "product" || x.id === r.product) &&
        (r.scope !== "cart" || r.scopedCart.includes(x.id));
      let kind = "cart",
        items = await eligible(r.cart.filter(fits), s);
      if (!items.length && r.scope !== "cart" && r.view && fits(r.view)) {
        kind = "product";
        items = await eligible([r.view], s, true);
      }
      if (!reason && !items.length)
        reason = "Out of stock or no eligible items";
      if (!reason && !ready) reason = "Channel verification required";
      if (!reason && +now - Number(r.due) > DAY) reason = "Reminder expired";
      if (!reason) {
        try {
          await claim(["shop:" + r.id, "contact:" + r.contactKey], now, DAY, s);
        } catch (e) {
          if (e.status !== 429) throw e;
          reason = "24-hour limit";
        }
      }
      const status = reason
        ? reason === "Order placed"
          ? "cancelled"
          : "suppressed"
        : real
          ? "sending"
          : "dry-run";
      const rec = receipt(
        r.id,
        r.channel,
        status,
        reason || (real ? "Sending" : "Dry run"),
        now,
        { contactKey: r.contactKey, kind },
      );
      if (!reason && real) {
        let url;
        if (kind === "cart") url = await link(r, "cart", items, now, s);
        else {
          const x = items[0],
            params = new URLSearchParams();
          if (x.size) params.set("size", x.size);
          if (x.colour) params.set("colour", x.colour);
          url = SITE + "/product/" + x.id + "?" + params;
        }
        outgoing = {
          channel: r.channel,
          to: open(r.contact),
          id: rec._id,
          kind,
          name: items[0].name,
          priceNote: kind === "product" ? items[0].priceNote : "",
          url,
          unsubscribe:
            r.channel === "email"
              ? await link(r, "stop", [], now, s)
              : undefined,
        };
      }
      await audit(rec, s);
      r.status = status;
      r.due = null;
      r.version++;
      if (r.scope !== "future") r.enabled = false;
      await r.save({ session: s });
    });
  } catch (e) {
    if (e.code === 11000) return true;
    throw e;
  }
  if (outgoing) {
    try {
      const [current, settings] = await Promise.all([
        M.Preference.exists({
          _id: due._id,
          status: "sending",
          version: due.version + 1,
        }),
        M.Config.findById("store").lean(),
      ]);
      if (!current || settings?.paused || settings?.dryRun || !liveGate() || !await maySend(due.due)) {
        await M.Receipt.updateOne(
          { _id: outgoing.id, status: "sending" },
          {
            $set: {
              status: "suppressed",
              reason: "Activity or permission changed",
            },
          },
        );
        return true;
      }
      const providerId = await p.send(outgoing);
      await M.Receipt.updateOne(
        { _id: outgoing.id, status: "sending" },
        { $set: { status: "sent", providerId, reason: "Provider accepted" } },
      );
    } catch (error) {
      await M.Receipt.updateOne(
        { _id: outgoing.id, status: "sending" },
        {
          $set: {
            status: error.definite ? "failed" : "unknown",
            reason: error.definite
              ? "Provider rejected message"
              : "Provider acceptance unknown; check provider before retrying",
          },
        },
      );
    }
  }
  return true;
}
async function redeem(token, confirm, now = new Date()) {
  if (typeof token !== "string" || !/^[\w-]{43}$/.test(token))
    throw bad("Link expired.", 410);
  const l = await M.Link.findOne({ _id: hash(token), expires: { $gt: now } });
  if (!l) throw bad("Link expired.", 410);
  if (l.kind === "stop") {
    if (confirm) {
      await stop({ contactKey: l.contactKey }, "Customer opted out", now);
      if (l.owner.startsWith("test:"))
        await M.Receipt.updateOne(
          { _id: "stop:" + l._id },
          {
            $setOnInsert: {
              ...receipt(
                l.owner,
                "email",
                "cancelled",
                "Test opt-out confirmed",
                now,
                { contactKey: l.contactKey },
              ),
              _id: "stop:" + l._id,
            },
          },
          { upsert: true },
        );
    }
    return { kind: "stop", stopped: !!confirm };
  }
  const r = await M.Preference.findById(l.owner);
  if (!r || r.contactKey !== l.contactKey || r.status === "cancelled")
    throw bad("Link expired.", 410);
  return {
    kind: "cart",
    items: await eligible(
      l.items.filter((x) =>
        r.cart.some(
          (v) => v.id === x.id && v.size === x.size && v.colour === x.colour,
        ),
      ),
    ),
  };
}
async function orderPlaced(order, now = new Date()) {
  if (!order || ["cancelled", "payment-pending"].includes(order.status)) return;
  const owner = order.user
    ? "u:" + order.user
    : order.guestSession
      ? "g:" + order.guestSession
      : null;
  if (!owner) return;
  const ids = new Set(order.items.map((x) => String(x.product)));
  await tx(async (session) => {
    const r = await M.Preference.findOne({
      _id: owner,
      status: { $in: ["scheduled", "sending"] },
    }).session(session);
    if (!r || (order.payment?.verifiedAt || order.createdAt) < r.started)
      return;
    const targets =
      r.scope === "product"
        ? [r.product]
        : r.scope === "cart"
          ? r.scopedCart
          : [r.view?.id, ...r.cart.map((x) => x.id)];
    if (!targets.some((id) => ids.has(id))) return;
    r.status = "cancelled";
    r.version++;
    r.due = null;
    if (r.scope !== "future") r.enabled = false;
    await r.save({ session });
    await audit(
      receipt(owner, r.channel, "cancelled", "Order placed", now),
      session,
    );
  });
}
async function reconcile(now = new Date()) {
  // Query a stable Gmail Message-ID following ambiguity. WhatsApp reports through signed callbacks.
  const row = await M.Receipt.findOneAndUpdate(
    {
      channel: "email",
      status: { $in: ["sending", "unknown"] },
      createdAt: { $lt: new Date(+now - 60000) },
      $or: [{ nextCheck: null }, { nextCheck: { $lte: now } }],
    },
    { $set: { nextCheck: new Date(+now + 3600000) } },
    { sort: { createdAt: 1 }, returnDocument: "after" },
  );
  if (!row) return;
  const providerId = await require("../sendEmail").findReminderMessage(row.id);
  if (providerId)
    await M.Receipt.updateOne(
      { _id: row.id, status: { $in: ["sending", "unknown"] } },
      {
        $set: {
          status: "sent",
          providerId,
          reason: "Gmail acceptance reconciled",
        },
      },
    );
}
module.exports = {
  M,
  bad,
  reconcile,
  orderPlaced,
  enabled,
  provider,
  contact,
  digest,
  open,
  seal,
  wording,
  cfg,
  challenge,
  verify,
  activity,
  stop,
  dispatch,
  redeem,
  allowedTest,
  liveGate,
  receipt,
  DAY,
};
