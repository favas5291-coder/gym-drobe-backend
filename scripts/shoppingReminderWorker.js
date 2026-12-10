"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
const connect = require("../config/db");
const { enabled, M } = require("../utils/reminders/service");
const { startReminderWorker } = require("../utils/reminders/worker");
async function main() {
  if (!enabled())
    throw Error("Configure the shopping reminder encryption key.");
  if (process.env.GYMDROBE_ENV)
    require("../utils/stagingReadiness").assertStagingIsolation(process.env);
  await connect();
  await Promise.all(Object.values(M).map((model) => model.createIndexes()));
  const stop = startReminderWorker();
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await stop();
    await mongoose.disconnect();
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, shutdown);
  console.log("Shopping reminder worker ready");
}
main().catch(async () => {
  console.error(
    "Shopping reminder worker startup failed. Check MongoDB and the reminder encryption key.",
  );
  await mongoose.disconnect();
  process.exitCode = 1;
});
