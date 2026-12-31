// The daily check by hand, and what a person can do about a missing entry.
//
//   npm run check:books              since the last finished check
//   npm run check:books -- --all     everything since the beginning
//   npm run check:books -- --book pi_...
//        books what is missing for one payment, from what Stripe shows, through
//        the same function as always. It never changes an existing entry.
//
// Reads no .env file: pass the deployment's settings in the environment
// (docs/operations.md). Exit code: 0 clean, 1 differences, 2 unfinished.

import { testPaymentsConfigured } from "../lib/app-mode";
import { OtherInstallation, runDailyCheck } from "../lib/daily-check";
import { closeDb } from "../lib/db";
import { installationMatches } from "../lib/installation";
import { reconcilePaymentById, reconcileResultReason } from "../lib/store";
import { isValidPaymentId } from "../lib/stripe";

const dollars = (cents: number) =>
  `${cents < 0 ? "-" : ""}$${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;

async function main(): Promise<number> {
  if (!testPaymentsConfigured() || !process.env.DATABASE_URL || !process.env.UPSTASH_REDIS_REST_URL) {
    console.error("Set the Stripe test keys, DATABASE_URL and the Upstash pair first.");
    return 2;
  }
  const elsewhere = () => {
    console.error("This database belongs to another Redis namespace or Stripe account.");
    return 2;
  };

  const book = process.argv.indexOf("--book");
  if (book !== -1) {
    const paymentId = process.argv[book + 1];
    if (!isValidPaymentId(paymentId)) {
      console.error("Usage: npm run check:books -- --book pi_...");
      return 2;
    }
    if (!(await installationMatches())) return elsewhere();
    const result = await reconcilePaymentById(paymentId);
    console.log(`${paymentId}: ${result.result} (${reconcileResultReason(result)})`);
    // Only these two mean that the money is in the books now.
    return result.result === "paid" || result.result === "unmatched_money" ? 0 : 1;
  }

  const report = await runDailyCheck({ all: process.argv.includes("--all") }).catch((err: unknown) => {
    if (err instanceof OtherInstallation) return null;
    throw err;
  });
  if (!report) return elsewhere();
  console.log(`Report ${report.id}: ${report.status}${report.reason ? ` (${report.reason})` : ""}`);
  console.log(`Compared ${report.comparedFrom ?? "the beginning"} to ${report.comparedTo}`);
  if (report.finishedEntries > 0) {
    console.log(`Unfinished work was completed first: ${report.finishedEntries} new entries`);
  }
  console.log(`${report.movements} movements at Stripe, ${report.orders} orders`);
  console.log(
    `Stripe ${dollars(report.stripeCents)} = our books ${dollars(report.bookedCents)}` +
      ` + not booked ${dollars(report.notBookedCents)}` +
      (report.stripeCents === report.bookedCents + report.notBookedCents ? "" : "   DOES NOT ADD UP")
  );
  for (const f of report.findings) {
    const where = [f.stripeTxnId, f.orderId && `order ${f.orderId}`].filter(Boolean).join(", ");
    console.log(`  ${f.isDifference ? "DIFFERENCE" : "shown"}  ${f.kind}  ${where}  ${JSON.stringify(f.detail)}`);
  }
  return report.status === "clean" ? 0 : report.status === "differences" ? 1 : 2;
}

main()
  .catch((err) => {
    console.error(`daily check failed: ${err instanceof Error ? err.name : "error"}`);
    return 2;
  })
  .then(async (code) => {
    await closeDb().catch(() => {});
    process.exit(code);
  });
