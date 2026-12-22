const express = require("express");
const dotenv = require("dotenv");
const cors = require("cors");
const mongoose = require("mongoose");

dotenv.config();

const connectDB = require("./config/db");
const initializeIndexes = require("./utils/initializeIndexes");

const Brand = require("./models/Brand");

const productRoutes = require("./routes/productRoutes");
const authRoutes = require("./routes/authRoutes");
const addressRoutes = require("./routes/addressRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");

const paymentWebhookRoutes = require(
  "./routes/paymentWebhookRoutes",
);

const supportRoutes = require("./routes/supportRoutes");
const adminRoutes = require("./routes/adminRoutes");
const supplierRoutes = require("./routes/supplierRoutes");

const {
  createSupplierPortalRouter,
} = require("./routes/supplierPortalRoutes");

const supplierPortalModels = require(
  "./models/SupplierPortal",
);

const kitRoutes = require("./routes/kitRoutes");

const packingLocationRoutes = require(
  "./routes/packingLocationRoutes",
);

const shippingProfileRoutes = require(
  "./routes/shippingProfileRoutes",
);

const shippingSettingsRoutes = require(
  "./routes/shippingSettingsRoutes",
);

const cartAddonRoutes = require(
  "./routes/cartAddonRoutes",
);

const packagePlanRoutes = require(
  "./routes/packagePlanRoutes",
);

const marketingRoutes = require(
  "./routes/marketingRoutes",
);

const SupportTicket = require("./models/SupportTicket");
const Supplier = require("./models/Supplier");
const KitTemplate = require("./models/KitTemplate");
const PackingLocation = require("./models/PackingLocation");
const ShippingProfile = require("./models/ShippingProfile");
const ShippingSettings = require("./models/ShippingSettings");
const PackagePlan = require("./models/PackagePlan");

const {
  Config: MarketingConfig,
  Consent: MarketingConsent,
  Event: MarketingEvent,
  Checkpoint: MarketingCheckpoint,
  FeedChunk: MarketingFeedChunk,
} = require("./models/MarketingStore");

const {
  DEFAULTS: MARKETING_DEFAULTS,
} = require("./utils/marketing/config");

const {
  startMarketingWorker,
  stopMarketingWorker,
} = require("./utils/marketing/worker");

const app = express();

app.use(cors());
const reminders = require("./routes/reminderRoutes");
reminders.webhook(app);

// API responses may contain customer data or current payment/stock state.
// Apply before parsers/routes so authentication, validation and error replies
// receive the same cache policy; raw webhook bytes remain untouched.
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const speed = process.env.PARTNER_IMPORT_ENABLED === "true"
  ? require("./utils/operations/performance") : null;
if (speed) {
  app.post("/api/performance/vitals", express.json({ limit: "1kb" }), speed.vitals);
  app.use(speed.observe);
}

// Razorpay signature verification requires the exact raw body.
// Keep this before express.json().
app.use(
  "/api/payment-webhooks",
  express.raw({
    type: "application/json",
    limit: "1mb",
  }),
  paymentWebhookRoutes,
);

if (process.env.PARTNER_IMPORT_ENABLED === "true") {
  app.post("/api/partner-events/:id", ...require("./routes/partnerRoutes").webhook());
}
app.use(
  express.json({
    limit: "1mb",
  }),
);

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "GymDrobe API is running",
    inventoryWorker: Boolean(stopPartnerWorker),
  });
});

const accessMetrics = process.env.PARTNER_IMPORT_ENABLED === "true"
  ? require("./utils/operations/access").meter()
  : null;
if (accessMetrics) {
  app.use([
    "/api/auth", "/api/admin", "/api/payments", "/api/billing",
    "/api/brands/admin", "/api/cart-addons/admin", "/api/kits/admin",
    "/api/promotions/admin", "/api/marketing/admin", "/api/marketplace/admin", "/api/orders/admin",
    "/api/products/admin", "/api/reminders/admin", "/api/supplier-portal/admin",
    "/api/support/admin",
  ], (req, res, next) => speed.isProbe(req) ? next() : accessMetrics.observe(req, res, next));
}
app.use("/api/notifications/devices", require("./routes/nativeNotificationRoutes")());
app.use("/api/messages", require("./routes/notificationRoutes"));
app.use("/api/reminders",reminders.router);
const shopMetrics = process.env.PARTNER_IMPORT_ENABLED === "true"
  ? require("./utils/operations/traffic").meter()
  : null;
if (shopMetrics) app.use(["/api/products", "/api/brands", "/api/promotions"],
  (req, res, next) => speed.isProbe(req) ? next() : shopMetrics.observe(req, res, next));
app.use("/api/products", productRoutes);
if (process.env.PARTNER_IMPORT_ENABLED === "true") {
  app.use("/api/admin/purchasing", require("./routes/purchasing"));
  app.use("/api/admin/operations", require("./routes/operations"));
  app.use("/api/admin/catalogue-review", require("./routes/catalogueReview"));
  app.use("/api/delivery-events", require("./routes/deliveryEvents"));
  app.use("/api/admin/manual-fulfilment", require("./routes/manualFulfilment"));
  app.use("/api/admin/partner-imports", require("./routes/partnerRoutes").router());
  app.use("/api/supplier-prices", require("./routes/supplierPriceRoutes").supplier());
}
app.use("/api/brands", require("./routes/brandRoutes")());
app.use("/api/auth", authRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/package-plans", packagePlanRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/marketplace", require("./routes/marketplaceRoutes").createMarketplaceRouter());

app.use(
  "/api/supplier-portal",
  createSupplierPortalRouter(),
);

app.use("/api/kits", kitRoutes);

app.use(
  "/api/packing-locations",
  packingLocationRoutes,
);

app.use(
  "/api/shipping-profiles",
  shippingProfileRoutes,
);

app.use(
  "/api/shipping-settings",
  shippingSettingsRoutes,
);

app.use("/api/cart-addons", cartAddonRoutes);
app.use("/api/marketing", marketingRoutes);
app.use("/api/promotions", require("./routes/promotionArtwork"));
app.use("/api/promotions", require("./routes/promotionPartners"));
app.use("/api/promotions", require("./routes/brandPromotions"));

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found.",
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  const status =
    error.type === "entity.too.large"
      ? 413
      : error.type === "entity.parse.failed"
        ? 400
        : 500;

  res.status(status).json({
    success: false,

    message:
      status === 413
        ? "Request is too large."
        : status === 400
          ? "Invalid JSON request."
          : "The server could not complete the request.",
  });
});

const PORT = process.env.PORT || 5000;

let server = null;
let startup = null;
let stopping = null;
let shuttingDown = false;
let marketingRetry = null;
let stopReminderWorker, stopPaymentHealth, stopNotifications, stopSearchWarmup;
let stopPartnerWorker, stopPurchasing, stopOperations, stopReviews;

async function initializeMarketing(attempt = 1) {
  if (shuttingDown) return;

  try {
    await Promise.all(
      [
        MarketingConfig,
        MarketingConsent,
        MarketingEvent,
        MarketingCheckpoint,
        MarketingFeedChunk,
      ].map((model) =>
        model.createIndexes({
          maxTimeMS: 10000,
        }),
      ),
    );

    if (shuttingDown) return;

    // Insert disabled defaults only when no configuration exists.
    // Preserve settings previously saved by an admin.
    try {
      await MarketingConfig.updateOne(
        {
          _id: "meta",
        },
        {
          $setOnInsert: {
            ...MARKETING_DEFAULTS,
            allowedEvents: [],
          },

          $set: {
            lastWorkerError: "",
          },
        },
        {
          upsert: true,
          runValidators: true,
          maxTimeMS: 2000,
        },
      );
    } catch (error) {
      // Another instance may have inserted the configuration.
      if (error.code !== 11000) {
        throw error;
      }
    }

    if (
      !shuttingDown &&
      server?.listening
    ) {
      startMarketingWorker();
    }
  } catch {
    // Optional marketing setup must not stop shopping.
    // Do not log credentials, event payloads or database messages.
    console.error(
      "Marketing setup paused. Shopping remains available.",
    );

    if (
      !shuttingDown &&
      MarketingConfig.db.readyState === 1
    ) {
      await MarketingConfig.updateOne(
        {
          _id: "meta",
        },
        {
          $set: {
            lastWorkerError:
              "MARKETING_WORKER_UNAVAILABLE",
          },
        },
        {
          maxTimeMS: 2000,
        },
      ).catch(() => {});
    }

    // Retry temporary setup failures at most twice.
    if (
      !shuttingDown &&
      attempt < 3
    ) {
      marketingRetry = setTimeout(
        () => {
          marketingRetry = null;

          void initializeMarketing(
            attempt + 1,
          );
        },
        60000,
      );

      marketingRetry.unref?.();
    }
  }
}


async function boot() {
  // A dedicated staging service must pass offline isolation checks BEFORE
  // any database connection, index creation, worker startup or HTTP listener.
  // Unset/production/development/test settings retain existing behavior.
  if (process.env.GYMDROBE_ENV) {
    require("./utils/stagingReadiness").assertStagingIsolation(process.env);
  }

  await connectDB();

  if (shuttingDown) {
    throw new Error(
      "SERVER_STOPPING",
    );
  }

  await initializeIndexes([
    require("./models/Address"),
    ...Object.values(require("./models/ShoppingReminder")),
    ...Object.values(require("./models/BrandPromotion")),
    require("./models/PromotionPartner"),
    ...Object.values(require("./models/Communication")),
    ...Object.values(require("./models/NativeNotification")),
    Brand,
    ...(process.env.PARTNER_IMPORT_ENABLED === "true" ? [...Object.values(require("./models/PartnerImport")), ...Object.values(require("./models/ManualFulfilment")),
      ...Object.values(require("./models/FounderInbox")), ...Object.values(require("./models/Performance")),
      ...Object.values(require("./models/Operations")), ...Object.values(require("./models/Purchasing")),
      require("./models/DeliveryEvent"), require("./models/SupplierPriceRequest")] : []),
    ...(process.env.PARTNER_IMPORT_ENABLED === "true" && process.env.MARKETPLACE_ENABLED !== "true"
      ? [require("./models/Order")] : []),
    SupportTicket,
    Supplier,
    KitTemplate,
    PackingLocation,
    ShippingProfile,
    ShippingSettings,
    PackagePlan,
    ...(process.env.SUPPLIER_PORTAL_ENABLED === "true"
      ? Object.values(supplierPortalModels)
      : []),
    ...(process.env.MARKETPLACE_ENABLED === "true"
      ? [require("./models/User"), require("./models/Product"), require("./models/Order"), ...Object.values(require("./models/Marketplace"))]
      : []),
  ]);

  if (process.env.MARKETPLACE_ENABLED === "true") {
    if (!/^[a-f\d]{64}$/i.test(process.env.MARKETPLACE_DATA_KEY || "")) throw new Error("MARKETPLACE_DATA_KEY_REQUIRED");
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid") throw new Error("MARKETPLACE_REPLICA_SET_REQUIRED");
    await require("./models/Marketplace").Quota.updateOne({_id:"global"},{$setOnInsert:{bytes:0}},{upsert:true});
  }

  if (shuttingDown) {
    throw new Error(
      "SERVER_STOPPING",
    );
  }

  await new Promise(
    (resolve, reject) => {
      server = app.listen(PORT);

      const onError = (error) => {
        server.off(
          "listening",
          onReady,
        );

        reject(error);
      };

      const onReady = () => {
        speed?.listening();
        server.off(
          "error",
          onError,
        );

        resolve();
      };

      server.once(
        "error",
        onError,
      );

      server.once(
        "listening",
        onReady,
      );
    },
  );


  console.log(
    `GymDrobe server running on http://localhost:${PORT}`,
  );

  // Serve shopping first.
  // Start marketing after its indexes are ready.
  if (speed && require("./utils/operations/speedProbes").production(process.env))
    stopSearchWarmup = require("./utils/publicSearch").start();
  void initializeMarketing();
  stopPaymentHealth = require("./utils/paymentHealth").start();
  if (process.env.PARTNER_IMPORT_ENABLED === "true" && process.env.PARTNER_IMPORT_EMBEDDED === "true") {
    stopPurchasing = require("./utils/purchasing").start();
    stopOperations = require("./utils/operations").start();
    stopReviews = require("./utils/reviewImports").start();
    stopPartnerWorker = require("./utils/partner/runner").startPartnerWorker();
  }
  stopNotifications = require("./utils/communications/worker").start();
  stopReminderWorker = require("./utils/reminders/worker").startReminderWorker();
  // No outbound messages: report only provider readiness after the listener is up.
  void Promise.all(["email","whatsapp"].map(async channel=>{
    const result=await require("./utils/reminders/provider").status(channel);
    console.info("Shopping reminder sender verification",channel,result.ready?"verified":result.reason);
  })).catch(()=>{});

  return server;
}

function startServer() {
  if (shuttingDown) {
    return Promise.reject(
      new Error(
        "SERVER_STOPPING",
      ),
    );
  }

  if (!startup) {
    startup = boot();
  }

  return startup;
}

function shutdown() {
  if (stopping) {
    return stopping;
  }

  shuttingDown = true;

  if (marketingRetry) {
    clearTimeout(
      marketingRetry,
    );

    marketingRetry = null;
  }

  const workersStopped = Promise.all([stopSearchWarmup?.(), stopPaymentHealth?.(), shopMetrics?.stop(), accessMetrics?.stop(), stopNotifications?.(), stopReminderWorker?.(), stopPartnerWorker?.(), stopPurchasing?.(), stopOperations?.(), stopReviews?.()]);
  stopMarketingWorker();

  stopping = (async () => {
    const deadline = setTimeout(
      () => {
        server?.closeAllConnections?.();
      },
      25000,
    );

    deadline.unref?.();

    try {
      // Finish pending startup before disconnecting MongoDB.
      // boot() checks shuttingDown before opening the listener.
      await workersStopped;
      await startup?.catch(
        () => {},
      );

      if (server?.listening) {
        await new Promise(
          (resolve, reject) => {
            server.close(
              (error) => {
                if (error) {
                  reject(error);
                } else {
                  resolve();
                }
              },
            );
          },
        );
      }
    } finally {
      try {
        await mongoose.disconnect();
      } finally {
        clearTimeout(
          deadline,
        );
      }
    }
  })();

  return stopping;
}

if (
  require.main === module
) {
  const stop = () => {
    void shutdown().catch(
      () => {
        console.error(
          "Server shutdown could not finish cleanly.",
        );

        process.exitCode = 1;
      },
    );
  };

  process.once(
    "SIGTERM",
    stop,
  );

  process.once(
    "SIGINT",
    stop,
  );

  startServer().catch(
    async () => {
      console.error(
        "Server startup failed. Check database connectivity, required indexes and the configured port.",
      );

      process.exitCode = 1;

      await shutdown().catch(
        () => {},
      );
    },
  );
}

module.exports = {
  app,
  startServer,
  shutdown,
};
