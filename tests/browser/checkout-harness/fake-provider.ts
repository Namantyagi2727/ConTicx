// Test-only: runs the tests' stand-in for Stripe on the local port the
// harnessed app is pointed at, prepares the local test database, and opens a
// small local control port for checks by hand:
//   POST /set-status?payment_id=..&status=..   move a payment's status
//   GET  /calls                                every request the fake received
//   GET  /payments                             id, status, client_secret of each
//   POST /knobs?createErrors=N&getReturns500=1&createResponseDelayMs=N
//                                              failure knobs (omitted = off)
// It empties the test Redis and test Postgres when it starts, like the test
// suite does. Nothing here contacts a real service.

import { createServer } from "node:http";
import { FakeStripe } from "../../fakes/stripe";
import { closeAdminDb, emptyTestDatabase, prepareTestDatabase } from "../../helpers/database";
import { flushTestRedis } from "../../helpers/redis";
import { TEST_STRIPE_PORT } from "../../setup/constants";

const CONTROL_PORT = 38172;

async function main() {
  await prepareTestDatabase();
  await Promise.all([emptyTestDatabase(), flushTestRedis()]);
  await closeAdminDb();

  const fake = new FakeStripe();
  await fake.start(TEST_STRIPE_PORT);

  createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (body: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));

    if (req.method === "POST" && url.pathname === "/set-status") {
      const payment = fake.getPayment(url.searchParams.get("payment_id") ?? "");
      if (!payment) return void res.writeHead(404).end("no such payment");
      payment.status = url.searchParams.get("status") ?? payment.status;
      return json({ payment_id: payment.id, status: payment.status });
    }
    if (req.method === "POST" && url.pathname === "/knobs") {
      fake.createErrors = { count: Number(url.searchParams.get("createErrors") ?? 0) || 0, when: "before" };
      fake.getReturns500 = url.searchParams.get("getReturns500") === "1";
      fake.createResponseDelayMs = Number(url.searchParams.get("createResponseDelayMs") ?? 0) || 0;
      return json({
        createErrors: fake.createErrors.count,
        getReturns500: fake.getReturns500,
        createResponseDelayMs: fake.createResponseDelayMs,
      });
    }
    if (url.pathname === "/calls") return json(fake.calls.map((c) => `${c.method} ${c.path}`));
    if (url.pathname === "/payments") {
      return json(
        fake.allPayments().map((p) => ({ payment_id: p.id, status: p.status, client_secret: p.client_secret }))
      );
    }
    res.writeHead(404).end();
  }).listen(CONTROL_PORT, "127.0.0.1");

  console.log(`stand-in for Stripe on ${TEST_STRIPE_PORT}, control on ${CONTROL_PORT}`);
}

main().catch((err) => {
  console.error(`harness setup failed: ${err instanceof Error ? err.message : "error"}`);
  process.exit(1);
});
