"use strict";
const {
  Connection,
  Reservation,
  Listing,
} = require("../../models/PartnerImport");
const { secureUrl, decrypt } = require("./access");
const { readPublic } = require("../productSource");
const conflict = () =>
  Object.assign(
    Error(
      "Supplier reservation could not be confirmed. Review the bag before continuing.",
    ),
    { status: 409, gymdrobe: true, code: "SUPPLIER_HOLD_REQUIRED" },
  );
async function transmit(source, hold, action) {
  const url = secureUrl(
    hold.endpoint.replace(/\/$/, "") + "/" + hold._id + "/" + action,
    source.origin,
  );
  const payload = JSON.stringify({
    reservationId: String(hold._id),
    items: hold.items,
  });
  const response = await readPublic(url, false, {
    origin: source.origin,
    authorization: decrypt(source.credential, source.origin),
    payload,
    types: ["application/json"],
    maxBytes: 16384,
  });
  return JSON.parse(response.buffer.toString());
}
async function transition(hold, action, send = transmit) {
  const source = await Connection.findById(hold.connection).select(
    "+credential",
  );
  if (!source || (action !== "release" && source.paused)) throw conflict();
  const desired = { hold: "held", commit: "committed", release: "released" }[
    action
  ];
  const response = await send(source, hold, action);
  if (
    response?.reservationId !== String(hold._id) ||
    response.state !== desired
  )
    throw conflict();
  const exp = new Date(response.expiresAt);
  if (
    action === "hold" &&
    !(
      exp.getTime() > Date.now() + 15000 &&
      exp.getTime() <= Date.now() + 86400000
    )
  )
    throw conflict();
  const from = {
    hold: ["requested", "held"],
    commit: ["held", "committing"],
    release: ["requested", "held", "committing", "committed"],
  }[action];
  return Reservation.findOneAndUpdate(
    { _id: hold._id, state: { $in: from } },
    {
      $set: {
        state: desired,
        ...(action === "hold" ? { expires: exp } : {}),
        lastError: "",
        nextCheck: action === "release" ? null : new Date(Date.now() + 60000),
      },
    },
    { returnDocument: "after" },
  );
}
async function reserve(order, items, send = transmit) {
  const imported = items.filter((i) => i.sourcing?.partnerListing);
  if (!imported.length) return;
  const groups = new Map();
  for (const item of imported) {
    const listing = await Listing.findById(item.sourcing.partnerListing).select(
      "connection externalId",
    );
    if (!listing) throw conflict();
    const key = String(listing.connection);
    if (!groups.has(key)) groups.set(key, []);
    groups
      .get(key)
      .push({
        productId: listing.externalId,
        size: item.selectedSize || "",
        color: item.selectedColor || "",
        quantity: item.quantity,
        pricePaise: Math.round(item.price * 100),
      });
  }
  for (const [connection, lines] of groups) {
    const source = await Connection.findById(connection);
    if (!source || source.paused) throw conflict();
    if (!source.reservationUrl) continue;
    const key = { order, connection };
    let hold;
    try {
      hold = await Reservation.findOneAndUpdate(
        key,
        {
          $setOnInsert: {
            items: lines,
            endpoint: source.reservationUrl,
            nextCheck: new Date(Date.now() + 60000),
          },
        },
        { upsert: true, returnDocument: "after" },
      );
    } catch (error) {
      if (error.code !== 11000) throw error;
      hold = await Reservation.findOne(key);
    }
    if (!hold || JSON.stringify(hold.items) !== JSON.stringify(lines))
      throw conflict();
    if (
      hold.state === "committed" ||
      (hold.state === "held" && hold.expires > Date.now() + 15000)
    )
      continue;
    if (!["requested", "held"].includes(hold.state)) throw conflict();
    try {
      if (!(await transition(hold, "hold", send))) throw conflict();
    } catch {
      throw conflict();
    }
  }
}
async function confirm(order, send = transmit) {
  const holds = await Reservation.find({ order });
  for (const hold of holds) {
    if (hold.state === "committed") continue;
    if (
      !["held", "committing"].includes(hold.state) ||
      !(hold.expires > Date.now())
    )
      throw conflict();
    await Reservation.updateOne(
      { _id: hold._id, state: "held" },
      { $set: { state: "committing" } },
    );
    const saved = await transition(hold, "commit", send);
    if (
      !saved &&
      !(await Reservation.exists({ _id: hold._id, state: "committed" }))
    )
      throw conflict();
  }
  return holds.map((h) => String(h.connection));
}
async function reconcile(send = transmit) {
  const now = new Date(),
    hold = await Reservation.findOneAndUpdate(
      { nextCheck: { $type: "date", $lte: now }, state: { $ne: "released" } },
      { $set: { nextCheck: new Date(Date.now() + 60000) } },
      { sort: { nextCheck: 1 }, returnDocument: "after" },
    );
  if (!hold) return;
  const order = await require("../../models/Order")
    .findById(hold.order)
    .select("status refund.status")
    .lean();
  try {
    if (
      !order ||
      order.status === "cancelled" ||
      ["pending", "refunded", "manual-required"].includes(
        order.refund?.status,
      ) ||
      (["held", "requested"].includes(hold.state) &&
        order.status === "payment-pending" &&
        (hold.expires || new Date(hold.createdAt.getTime() + 86400000)) <= now)
    )
      await transition(hold, "release", send);
    else if (order.status === "delivered")
      await Reservation.updateOne(
        { _id: hold._id },
        { $set: { nextCheck: null } },
      );
  } catch {
    await Reservation.updateOne(
      { _id: hold._id },
      {
        $set: {
          lastError: "Supplier reservation reconciliation requires attention.",
          nextCheck: new Date(Date.now() + 300000),
        },
      },
    );
  }
}
module.exports = { reserve, confirm, reconcile, transition };
