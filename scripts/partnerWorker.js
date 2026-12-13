"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
const connect = require("../config/db");
const models = require("../models/PartnerImport");
const { startPartnerWorker } = require("../utils/partner/runner");
async function run() {
  if (process.env.PARTNER_IMPORT_ENABLED !== "true")
    throw Error("Enable the partner importer before starting its worker.");
  if (process.env.GYMDROBE_ENV)
    require("../utils/stagingReadiness").assertStagingIsolation(process.env);
  await connect();
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== "isdbgrid")
    throw Error("Partner imports require MongoDB transactions.");
  await Promise.all([...Object.values(models), ...Object.values(require('../models/ManualFulfilment')), require('../models/Order')].map((m) => m.createIndexes()));
  const stop = startPartnerWorker();
  await new Promise(resolve => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await stop();
  await mongoose.disconnect();
}
run().catch(async (error) => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
