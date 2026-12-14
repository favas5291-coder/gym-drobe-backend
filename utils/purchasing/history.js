"use strict";
const { check } = require("./rules");

const minute = 60_000;
const recent = 10 * minute;
const period = 30 * 24 * 60 * minute;

// Compare the whole cart as a multiset. Two separate lines, or a different
// quantity of the same option, must not be mistaken for a replay.
function cart(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const lines = [];
  for (const i of items) {
    if (!i?.product || !Number.isSafeInteger(i.quantity) || i.quantity <= 0)
      return null;
    lines.push(
      JSON.stringify([
        String(i.product),
        i.selectedColor || "",
        i.selectedSize || "",
        i.sourcing?.variantId || "",
        i.quantity,
        i.price,
      ]),
    );
  }
  return JSON.stringify(lines.sort());
}

// The only effect is a pre-quote handoff for human review. No enduring score,
// contact field, free text, or cross-account identity matching is used.
async function checkHistory(order, session = null, now = Date.now()) {
  const account = order.user;
  if (!account && !order.guestSession) return;
  const created = Number(order.createdAt);
  if (!Number.isFinite(created)) return;
  const facets = {
    candidates: [
      {
        $match: {
          createdAt: {
            $gte: new Date(created - recent),
            $lte: new Date(created + recent),
          },
          status: {
            $in: ["confirmed", "processing", "shipped", "out-for-delivery"],
          },
          "payment.status": "paid",
          "pricing.currency": "INR",
          "pricing.finalTotal": order.pricing.finalTotal,
        },
      },
      {
        $project: {
          _id: 0,
          "items.product": 1,
          "items.selectedColor": 1,
          "items.selectedSize": 1,
          "items.sourcing.variantId": 1,
          "items.quantity": 1,
          "items.price": 1,
        },
      },
    ],
  };
  if (account) {
    // Only the two exact server-generated events from cancelOrder qualify.
    // Inventory failures and unlabeled cancellations carry no customer signal.
    facets.cancellations = [
      {
        $match: {
          status: "cancelled",
          "cancellation.status": "cancelled",
          "tracking.events": {
            $elemMatch: {
              status: "cancelled",
              description: {
                $in: [
                  "Order cancelled by customer.",
                  "Order cancelled. Refund of recorded money paid requested.",
                ],
              },
            },
          },
        },
      },
      { $count: "orders" },
    ];
    facets.delivery = [
      {
        $match: {
          status: { $in: ["shipped", "out-for-delivery"] },
          "payment.method": { $in: ["cod", "cod-partial"] },
          $or: [
            { "tracking.exception.type": "delivery-attempt-failed" },
            { "directShipments.status": "delivery-failed" },
          ],
        },
      },
      { $count: "orders" },
    ];
  }
  const [history] = await require("../../models/Order")
    .aggregate([
      {
        $match: {
          ...(account
            ? { user: account }
            : { guestSession: order.guestSession }),
          _id: { $ne: order._id },
          createdAt: {
            $gte: new Date(now - (account ? period : recent)),
            $lte: new Date(now),
          },
          "metadata.demo": false,
        },
      },
      { $sort: { createdAt: -1 } },
      { $limit: 100 },
      { $facet: facets },
    ])
    .session(session);
  const current = cart(order.items);
  check(
    !current ||
      !history.candidates.some(
        (candidate) => cart(candidate.items) === current,
      ),
    "Check for a second payment for the same basket.",
  );
  check(
    (history.cancellations?.[0]?.orders || 0) < 3,
    "Confirm the order after recent customer cancellations.",
  );
  check(
    (history.delivery?.[0]?.orders || 0) < 2,
    "Verify delivery details after unresolved COD delivery attempts.",
  );
}
module.exports = { checkHistory, cart };
