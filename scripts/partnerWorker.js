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
  await Promise.all([...Object.values(models), ...Object.values(require("../models/Operations")),
    ...Object.values(require("../models/FounderInbox")), ...Object.values(require("../models/Performance")),
    ...Object.values(require("../models/Communication")), ...Object.values(require("../models/NativeNotification")),
    ...Object.values(require("../models/Purchasing")), require("../models/DeliveryEvent"), ...Object.values(require('../models/ManualFulfilment')), require('../models/Order')].map((m) => m.createIndexes()));
  const stop = startPartnerWorker();
  const stopPurchasing = require("../utils/purchasing").start();
  const stopOperations = require("../utils/operations").start();
  const stopReviews = require("../utils/reviewImports").start();
  await new Promise(resolve => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await Promise.all([stop(),stopPurchasing(),stopOperations(),stopReviews()]);
  await mongoose.disconnect();
}
run().catch(async (error) => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
