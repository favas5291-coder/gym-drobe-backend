"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  edits,
  review,
  serialize,
  revenue,
  manualItem,
} = require("../utils/partner/manualLine");
const connection = {
  _id: "c",
  platform: "shopify",
  supplier: "s",
  origin: "https://brand.example.com",
  currency: "INR",
  statusSales: true,
};
const sourcing = {
  manualRetail: true,
  partnerListing: "listing",
  supplier: "s",
  connection: "c",
  sourceUnitPaise: 169900,
  variantId: "105",
};
const item = {
  name: "Hoodie",
  product: "p",
  selectedSize: "L",
  selectedColor: "Black",
  sourcing,
  price: 1799,
  quantity: 1,
};
const order = {
  items: [item],
  status: "confirmed",
  payment: {
    method: "razorpay",
    status: "paid",
    amountDue: 0,
    amountPaid: 1799,
  },
  pricing: { shipping: 0, finalTotal: 1799 },
  shippingAddress: {
    fullName: "Staff fixture",
    phone: "500",
    addressLine: "Street",
    email: "private@example.com",
  },
};
const variant = {
  id: "105",
  size: "L",
  color: "Black",
  sourcePrice: 1699,
  availability: true,
};
const listing = {
  connection: "c",
  product: "p",
  lastVerified: new Date(),
  canonical: connection.origin + "/products/hoodie",
  source: { variants: [variant] },
};
const line = { _id: "l", version: 0, index: 0, status: "Awaiting purchase" };
const receipt = {
  version: 0,
  status: "Purchased",
  supplierOrderNumber: "AB-12",
  purchaseAmount: 1699,
  shippingCost: 40,
  expenses: 36,
};

test("retail orders open the validated exact option and keep customer details out of URLs", () => {
  assert.equal(manualItem(item), true);
  assert.equal(manualItem({ ...item, marketplace: {} }), false);
  assert.equal(
    manualItem({ ...item, sourcing: { partnerListing: "listing" } }),
    false,
  );
  const view = serialize(order, line, review(order, line, listing, connection));
  assert.equal(
    view.sourceUrl,
    "https://brand.example.com/products/hoodie?variant=105",
  );
  assert.equal(view.availability, "available");
  assert.equal(view.sourcePrice, 1699);
  assert.equal(view.markup, 100);
  assert.equal(view.estimatedContribution, null);
  assert.equal(view.actualContribution, null);
  assert.equal(view.deliveryText, "Staff fixture\nStreet\n500");
  assert.equal(view.alerts.length, 0);
  for (const bad of [
    { ...listing, canonical: "https://other.example.com/hoodie" },
    { ...listing, product: "different" },
    { ...listing, source: { variants: [{ ...variant, id: "106" }] } },
  ]) {
    const result = review(order, line, bad, connection);
    assert.ok(result.urgent);
    assert.equal(result.sourceUrl, null);
  }
});
test("a price rise, stock shortfall, unavailable delivery and negative margin alert separately", () => {
  const result = review(
    order,
    line,
    {
      ...listing,
      source: {
        fulfillmentReady: false,
        variants: [{ ...variant, sourcePrice: 1850, stock: 0 }],
      },
    },
    connection,
  );
  assert.equal(result.availability, "unavailable");
  assert.equal(result.alerts.length, 4);
  assert.equal(result.currentPrice, 1850);
  const stale = review(
    order,
    line,
    { ...listing, lastVerified: new Date(0) },
    connection,
  );
  assert.equal(stale.availability, "unknown");
  assert.equal(stale.currentPrice, null);
  for (const offer of [{ saleEnd: "2000-01-01" }, { membersOnly: true }]) {
    const expired = review(
      order,
      line,
      { ...listing, source: { ...listing.source, ...offer } },
      connection,
    );
    assert.equal(expired.currentPrice, null);
    assert.equal(expired.urgent, true);
  }
});
test("recorded costs reconcile to paise, with no edits to the customer's order", () => {
  const purchase = { ...line, ...edits(order, line, receipt), version: 1 };
  const result = review(order, purchase, listing, connection);
  assert.equal(result.actualContribution, 24);
  assert.equal(result.pending, false);
  assert.equal(order.status, "confirmed");
  assert.equal(order.payment.amountPaid, 1799);
  assert.throws(() => edits(order, purchase, receipt), { status: 409 });
  assert.throws(
    () => edits(order, purchase, { version: 1, status: "Shipped" }),
    /courier/,
  );
  assert.throws(
    () =>
      edits(order, purchase, {
        version: 1,
        status: "Shipped",
        trackingUrl: "http://other.example.com",
      }),
    /HTTPS/,
  );
  const ship = edits(order, purchase, {
    version: 1,
    status: "Shipped",
    courier: "Brand",
    trackingNumber: "1234",
    dispatchDate: "2026-11-30",
  });
  assert.equal(ship.status, "Shipped");
  assert.throws(
    () =>
      edits(order, purchase, {
        ...ship,
        version: 1,
        expectedDeliveryDate: "2026-11-01",
      }),
    /earlier|before/,
  );
  assert.throws(() => edits(order, line, { ...receipt, status: "Refunded" }), {
    status: 409,
  });
  assert.throws(() => edits({ ...order, status: "cancelled" }, line, receipt), {
    status: 409,
  });
  assert.throws(
    () =>
      edits(
        { ...order, payment: { status: "partially-paid", amountDue: 30 } },
        line,
        receipt,
      ),
    { status: 409 },
  );
});
test("multi-brand discounts and shipping allocations conserve receipts exactly", () => {
  const o = {
    items: [item, item, item],
    pricing: { shipping: 99.23, finalTotal: 5199.24 },
  };
  const lines = o.items.map((_, i) => revenue(o, i));
  assert.equal(
    lines.reduce((a, r) => a + r.customerShipping, 0),
    9923,
  );
  assert.equal(
    lines.reduce((a, r) => a + r.selling, 0),
    510001,
  );
});

test("the full locality and district are retained in the administrator delivery text", () => {
  const destination = {
    ...order,
    shippingAddress: { ...order.shippingAddress, locality: "West Gate", district: "Sample District" },
  };
  const view = serialize(destination, line, review(destination, line, listing, connection));
  assert.equal(view.deliveryText, "Staff fixture\nStreet\nWest Gate\nSample District\n500");
  assert.ok(!view.sourceUrl.includes("West"));
});

test("owner checks a new observation without changing prices, order or supplier selection", () => {
  const { liveObservation } = require("../utils/partner/manualLine");
  const original = {...listing, externalId:"10"};
  const raw = {...listing.source,id:10,url:listing.canonical,fulfillmentReady:true};
  const stored = {...order, items:[{...item,sourcing:{...sourcing,sourceProductId:"10",
    sourceBarcode:"00111222",checkedMrpPaise:219900,checkedMrpMethod:"Variant MRP"}}]};
  const view=serialize(stored,line,review(stored,line,original,connection));
  assert.equal(view.mrpAtCheckout,2199);
  assert.equal(view.barcode,"00111222");
  assert.equal(view.brandProductId,"10");
  const check=patch=>liveObservation(stored,line,original,connection,{...raw,...patch},view);
  assert.equal(check({}).changed,false);
  assert.equal(check({variants:[{...variant,stock:0}]}).changed,true);
  assert.equal(check({variants:[{...variant,sourcePrice:1499}]}).currentPrice,1499);
  assert.throws(()=>check({id:11}),/identity/);
  assert.throws(()=>check({variants:[{...variant,id:"106"}]}),/option/);
  assert.equal(view.sourcePrice,1699);
  assert.equal(stored.items[0].price,1799);
});
