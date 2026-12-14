"use strict";
// All test data stays on an ephemeral database on a loopback replica set.
// No real supplier, customer token, payment or notification provider is used.
const { randomBytes, createHmac, randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Order = require("../../models/Order");
const User = require("../../models/User");
const { Line } = require("../../models/ManualFulfilment");
const { Attempt } = require("../../models/Purchasing");
const DeliveryEvent = require("../../models/DeliveryEvent");
const Ticket = require("../../models/SupportTicket");

async function main() {
  const port = Number(process.env.PARTNER_TEST_PORT || 27157);
  await mongoose.connect(
    "mongodb://127.0.0.1:" +
      port +
      "/delivery_qa_" +
      randomBytes(8).toString("hex") +
      "?directConnection=true",
    { serverSelectionTimeoutMS: 4000 },
  );
  const connection = new mongoose.Types.ObjectId();
  const secret = randomBytes(32).toString("hex");
  process.env.GYMDROBE_DELIVERY_KEYS = JSON.stringify({ [connection]: secret });
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  const customer = new mongoose.Types.ObjectId(),
    stranger = new mongoose.Types.ObjectId();
  const order = new mongoose.Types.ObjectId();
  const api = express();
  api.use(express.json());
  api.use("/orders", require("../../routes/orderRoutes"));
  api.use("/support", require("../../routes/supportRoutes"));
  api.use("/delivery-events", require("../../routes/deliveryEvents"));
  const server = api.listen(0, "127.0.0.1");
  try {
    await Promise.all(
      [Order, User, Line, Attempt, DeliveryEvent, Ticket].map((m) => m.init()),
    );
    await User.collection.insertMany(
      [customer, stranger].map((_id) => ({
        _id,
        role: "customer",
        name: "Fixture",
        email: String(_id) + "@example.invalid",
      })),
    );
    const purchasedAt = new Date(Date.now() - 60000);
    const orderNumber = "GD-123";
    await Order.collection.insertOne({
      _id: order,
      user: customer,
      orderNumber,
      status: "processing",
      payment: { status: "paid", amountDue: 0 },
      items: [
        {
          name: "Fixture",
          product: new mongoose.Types.ObjectId(),
          quantity: 1,
          sourcing: { connection, manualRetail: true, sourceUnitPaise: 32500 },
        },
      ],
    });
    const supplierOrderNumber = "private123";
    await Line.create({
      order,
      index: 0,
      status: "Purchased",
      purchasedAt,
      supplierOrderNumber,
    });
    await Attempt.create({
      _id: new mongoose.Types.ObjectId(),
      reference: "ref1",
      connection,
      order,
      index: 0,
      status: "purchased",
      supplierOrderNumber,
    });
    async function request(
      path,
      body,
      actor = customer,
      method = body ? "POST" : "GET",
    ) {
      const response = await fetch(
        "http://127.0.0.1:" + server.address().port + path,
        {
          method,
          headers: {
            "Content-Type": "application/json",
            ...(actor
              ? {
                  Authorization:
                    "Bearer " +
                    jwt.sign({ userId: String(actor) }, process.env.JWT_SECRET),
                }
              : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      return { status: response.status, data: await response.json() };
    }
    const sign = (fields) => {
      const sentAt = Date.now(),
        payload = JSON.stringify(fields);
      return {
        connection: String(connection),
        sentAt,
        payload,
        signature: createHmac("sha256", secret)
          .update(connection + "." + sentAt + "." + payload)
          .digest("hex"),
      };
    };
    const body = {
      requestId: randomUUID(),
      category: "Delivery",
      subject: "Delivery",
      message: "Where is my order?",
      orderId: orderNumber,
    };
    assert.equal((await request("/support", body, stranger)).status, 400);
    const delivery = {
      reference: "ref1",
      id: "1",
      supplierOrderNumber,
      occurredAt: new Date(Date.now() - 2000).toISOString(),
      status: "in-transit",
      carrier: "Sample",
      trackingNumber: "ABC",
    };
    const before = await request("/orders/" + orderNumber);
    assert.equal(before.data.order.cancellationReview, true);
    assert.equal(
      (
        await request(
          "/orders/" + orderNumber + "/cancel",
          { reason: "testing only" },
          customer,
          "PUT",
        )
      ).status,
      409,
    );
    assert.equal((await request("/delivery-events", {}, null)).status, 401);
    const first = await request("/delivery-events", sign(delivery), null);
    assert.deepEqual(first, {
      status: 200,
      data: { success: true, duplicate: false },
    });
    assert.equal(
      (await request("/delivery-events", sign(delivery), null)).data.duplicate,
      true,
    );
    assert.equal(
      (
        await request(
          "/delivery-events",
          sign({ ...delivery, status: "delivered" }),
          null,
        )
      ).status,
      409,
    );
    assert.equal(
      (await request("/orders/" + orderNumber, undefined, stranger)).status,
      404,
    );
    const track = await request("/orders/" + orderNumber);
    assert.equal(track.data.order.supplierShipments[0].status, "in-transit");
    assert.equal(track.data.order.status, "shipped");
    assert.ok(!JSON.stringify(track.data).includes(supplierOrderNumber));
    assert.ok(!JSON.stringify(track.data).includes("sourceUnitPaise"));
    const support = await request("/support", body);
    assert.equal(support.status, 201);
    assert.equal(support.data.ticket.messages[1].automatic, true);
    assert.match(support.data.ticket.messages[1].text, /in transit/);
    await request("/support", body);
    assert.equal(await Ticket.countDocuments(), 1);
    assert.equal(
      (
        await request("/support", {
          ...body,
          requestId: randomUUID(),
          message: "My parcel is missing",
        })
      ).data.ticket.priority,
      "review",
    );
    const done = await request(
      "/delivery-events",
      sign({
        ...delivery,
        id: "2",
        status: "delivered",
        occurredAt: new Date().toISOString(),
      }),
      null,
    );
    assert.equal(done.status, 200);
    assert.equal(await DeliveryEvent.countDocuments(), 2);
    assert.equal(
      (await request("/orders/" + orderNumber)).data.order.status,
      "delivered",
    );
    const reverse = {
      ...delivery,
      id: "3",
      status: "return-collected",
      trackingNumber: "R123",
      occurredAt: new Date().toISOString(),
    };
    assert.equal(
      (await request("/delivery-events", sign(reverse), null)).status,
      409,
    );
    const approvedAt = new Date();
    await Order.updateOne(
      { _id: order },
      {
        $set: {
          returnRequest: {
            type: "return",
            status: "approved",
            approvedAt,
            items: [{ index: 0, quantity: 1 }],
          },
          "refund.status": "pending",
        },
      },
    );
    assert.equal(
      (
        await request(
          "/delivery-events",
          sign({
            ...reverse,
            occurredAt: new Date(approvedAt - 10).toISOString(),
          }),
          null,
        )
      ).status,
      409,
    );
    reverse.occurredAt = new Date().toISOString();
    assert.equal(
      (await request("/delivery-events", sign(reverse), null)).status,
      200,
    );
    assert.equal(
      (await request("/delivery-events", sign(reverse), null)).data.duplicate,
      true,
    );
    const afterReturn = (await request("/orders/" + orderNumber)).data.order;
    assert.equal(afterReturn.supplierShipments.length, 2);
    assert.equal(afterReturn.refund.status, "pending");
    assert.equal(afterReturn.payment.status, "paid");
    assert.equal(afterReturn.status, "delivered");
    console.log(
      "PASS signed delivery events, replay safety, scoped support, payment privacy, cancellation hold, confirmed delivery and approved reverse logistics",
    );
  } finally {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exitCode = 1;
});
