// Uses a unique database on a disposable loopback replica. No provider or web server.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto"),
  mongoose = require("mongoose");
const M = require("../../models/ShoppingReminder"),
  Product = require("../../models/Product");
const { once } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");
const input = new URL(process.env.GYMDROBE_TEST_MONGO_URI);
if (
  input.protocol !== "mongodb:" ||
  !["127.0.0.1", "localhost"].includes(input.hostname) ||
  !input.pathname.startsWith("/gymdrobe_fixture_")
)
  throw Error("Disposable loopback database required");
input.pathname =
  "/gymdrobe_fixture_reminder_" + crypto.randomUUID().replaceAll("-", "");
let child;
async function launch() {
  child = spawn(process.execPath, ["scripts/shoppingReminderWorker.js"], {
    env: {
      ...process.env,
      MONGO_URI: input.href,
      REMINDER_SECRET: "a".repeat(64),
      REMINDER_LIVE_ALLOWED: "false",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  const processRef = child;
  for (let n = 0; n < 120; n++) {
    output += processRef.stdout.read()?.toString() || "";
    if (output.includes("worker ready")) return;
    assert.equal(processRef.exitCode, null);
    await wait(100);
  }
  throw Error("Worker did not start");
}
async function stop() {
  if (child && child.exitCode === null) {
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await done;
  }
  child = null;
}
(async () => {
  await mongoose.connect(input.href);
  try {
    await launch();
    const id = new mongoose.Types.ObjectId(),
      owner = "g:" + new mongoose.Types.ObjectId();
    await Product.collection.insertOne({
      _id: id,
      name: "Controlled product",
      stock: 1,
      isActive: true,
    });
    await M.Config.create({ _id: "store", dryRun: true, delay: 60 });
    await M.Preference.create({
      _id: owner,
      channel: "email",
      scope: "product",
      product: String(id),
      view: { id: String(id), quantity: 1 },
      enabled: true,
      status: "scheduled",
      started: new Date(),
      due: new Date(Date.now() + 2000),
      expires: new Date(Date.now() + 86400000),
    });
    await stop();
    await wait(2100);
    await launch();
    for (
      let n = 0;
      n < 50 && !(await M.Receipt.exists({ owner, status: "dry-run" }));
      n++
    )
      await wait(300);
    assert.equal(
      await M.Receipt.countDocuments({ owner, status: "dry-run" }),
      1,
    );
    await stop();
    await launch();
    await wait(1400);
    assert.equal(
      await M.Receipt.countDocuments({ owner, status: "dry-run" }),
      1,
    );
    console.log(
      "PASS standalone worker with no HTTP server or browser restored an overdue job after termination and recorded one dry run across two restarts.",
    );
  } finally {
    await stop();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
