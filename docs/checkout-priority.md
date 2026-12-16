# Checkout priority during catalogue imports

The primary inventory reader, serial pricing and sales checks, payment reconciliation and reservation workers keep running. Three other catalogue readers can start optional work. A reduction applies at the **next** page boundary. It never aborts a request already submitted to a supplier or cancels a database transaction.

The embedded worker defers optional pages while quotes and payments are in flight. Each request releases its signal once, including disconnects, with a 15-second upper bound. A server error or timeout, slow successful quote, failed or slow MongoDB pool acquisition, pool occupancy at 85% or high RSS starts a cooldown. The controller admits one more reader every recovery interval with no new pressure, up to three. A private import waiting a minute gets priority for the next slot and can borrow an empty reader pool during cooldown when checkout, memory and database demand permit.

The separate worker reads only recent committed server quote histograms every 30 seconds. Local pressure is immediate. Cross-process signals are delayed by the one-minute histogram flush and polling, and no request details travel between processes. Browser timings are diagnostic only. The admin performance view shows the capacity of the API process, including counters since its last restart.

## Optional settings

| Setting | Default | Meaning |
| --- | --- | --- |
| PARTNER_SLOW_QUOTE_MS | 3000 | Slow successful server quote in milliseconds |
| PARTNER_DB_WAIT_MS | 250 | Slow database connection acquisition in milliseconds |
| PARTNER_RSS_LIMIT_MB | 85% of the process memory constraint | Absolute resident memory in MiB. With no detected limit set this explicitly to use the memory signal. |
| PARTNER_RECOVERY_STEP_MS | 15000 | Recovery interval in milliseconds |

Use positive whole numbers. No new service or configuration is required. Removing an override restores the default on restart.

## Local tests

Use a disposable MongoDB replica set on loopback. From the API repository run the following, replacing 27018 with its port.

```sh
GYMDROBE_WATCHDOG_MONGO_PORT=27018 node --test tests/checkout-priority.test.js tests/performance-manager.test.js tests/performance-samples.test.js tests/partner-scheduler.test.js
for count in 100 1000 10000
do
  PARTNER_TEST_PORT=27018 PARTNER_SCALE_ROWS=$count node scripts/qa/partner-scale.cjs
done
```

The scale script imports and rechecks synthetic records under one reader with a concurrent HTTP shopper. It uses a local supplier fixture and a test gateway. Read queue time from the inventory check, and compare enqueue time, throughput and the median and p95 for product details and non-reserving quotes in each result. The small run only measures one cold quote during initial import. Repeat the benchmark on equivalent hardware with matching background activity before attributing a timing change to a release. Separate scheduler tests drive competing readers, failures and recovery with a controlled clock.
