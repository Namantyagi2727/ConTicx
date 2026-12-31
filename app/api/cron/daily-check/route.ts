import { createHash, timingSafeEqual } from "node:crypto";
import { bookingUnavailable, paymentsUnavailableResponse } from "@/lib/app-mode";
import { OtherInstallation, runDailyCheck } from "@/lib/daily-check";
import { runLogged } from "@/lib/log";
import { jsonNoStore } from "@/lib/order-access";

// The daily check, called once a day by the hosting platform's scheduler
// (vercel.json) with CRON_SECRET as a bearer token. Without that secret set,
// nobody can start it.
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function authorized(request: Request, secret: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`));
}

export async function GET(request: Request) {
  return runLogged("daily_check", request, async (log) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || secret.length < 16) return jsonNoStore({ error: "Not configured" }, 503);
    if (!authorized(request, secret)) return jsonNoStore({ error: "Unauthorized" }, 401);
    const unavailable = bookingUnavailable();
    if (unavailable) return unavailable;

    const report = await runDailyCheck().catch((err: unknown) => {
      if (err instanceof OtherInstallation) return null;
      throw err;
    });
    if (!report) return paymentsUnavailableResponse();
    log.set({ outcome: report.status });
    // Not a server error: the check worked, and what it found is saved.
    return jsonNoStore(report, report.status === "unfinished" ? 503 : 200);
  });
}
