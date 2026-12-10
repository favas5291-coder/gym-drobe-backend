"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
const connect = require("../config/db");
const models = require("../models/PartnerImport");
const { tick } = require("../utils/partner/worker");
async function run() {
  if (process.env.PARTNER_IMPORT_ENABLED !== "true")
    throw Error("Enable the partner importer before starting its worker.");
  if (process.env.GYMDROBE_ENV)
    require("../utils/stagingReadiness").assertStagingIsolation(process.env);
  await connect();
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== "isdbgrid")
    throw Error("Partner imports require MongoDB transactions.");
  await Promise.all(Object.values(models).map((m) => m.createIndexes()));
  let stop = false;
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      stop = true;
    });
  try {
    while (!stop) {
      let worked = false;
      try {
        await require("../utils/partner/reservations").reconcile();
        worked = await tick();
      } catch {
        console.error("Partner worker unable to complete this tick.");
      }
      await new Promise((resolve) => setTimeout(resolve, worked ? 100 : 2000));
    }
  } finally {
    await mongoose.disconnect();
  }
}
run().catch(async (error) => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
