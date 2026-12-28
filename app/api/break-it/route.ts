import { bookingUnavailable, paymentsUnavailableResponse, testPaymentsConfigured } from "@/lib/app-mode";
import { checkRequestOrigin } from "@/lib/app-origin";
import { claimRun, dropClaim, ownRuns, readRun, runScenario } from "@/lib/break-it";
import { isScenarioId, PRACTICE_SEATS, SCENARIOS, type BreakItOverview } from "@/lib/break-it-scenarios";
import { lastCheck } from "@/lib/daily-check";
import { authenticateGuest } from "@/lib/guest-session";
import { installationMatches } from "@/lib/installation";
import { runLogged, type RequestLog } from "@/lib/log";
import { isValidAttemptId, jsonNoStore, originRejected, readSmallJson, sessionRequired } from "@/lib/order-access";
import { localStripeBase } from "@/lib/stripe";
import { limitBreakIt, limitBreakItRead, rateLimitedResponse } from "@/lib/rate-limit";

// The break-it page.
//
// GET   the scenarios, this visitor's own runs, and how the last daily check
//       went.
// POST  { scenario, runId }: runs one scenario and answers when it is over. The
//       same runId again returns the same run and never starts a second one.
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(request: Request) {
  return runLogged("break_it.overview", request, async () => {
    const unavailable = bookingUnavailable();
    if (unavailable) return unavailable;
    const guest = await authenticateGuest(request);
    if (!guest) return sessionRequired();
    const limited = await limitBreakItRead(request, guest.ownerHash);
    if (!limited.ok) return rateLimitedResponse(limited);
    const [runs, check] = await Promise.all([ownRuns(guest.ownerHash), lastCheck()]);
    const overview: BreakItOverview = {
      scenarios: SCENARIOS,
      runs,
      lastCheck: check,
      seatsPerRun: PRACTICE_SEATS,
      standIn: localStripeBase() !== null,
    };
    return jsonNoStore(overview);
  });
}

export async function POST(request: Request) {
  return runLogged("break_it.run", request, (log) => handle(request, log));
}

async function handle(request: Request, log: RequestLog): Promise<Response> {
  const unavailable = bookingUnavailable();
  if (unavailable) return unavailable;
  // Asked again here and not only at start-up: this page pays.
  if (!testPaymentsConfigured()) return paymentsUnavailableResponse();
  const origin = checkRequestOrigin(request);
  if (!origin.ok) return originRejected(origin);
  const guest = await authenticateGuest(request);
  if (!guest) return sessionRequired();

  const body = await readSmallJson(request);
  const scenario = body?.scenario;
  const runId = body?.runId;
  if (!isScenarioId(scenario) || !isValidAttemptId(runId)) {
    return jsonNoStore({ code: "invalid_request", error: "Missing or invalid run" }, 400);
  }
  if (!(await installationMatches())) return paymentsUnavailableResponse();

  const claim = await claimRun(guest.ownerHash, runId, scenario);
  if (claim.kind === "exists") return jsonNoStore(await readRun(guest.ownerHash, runId));
  if (claim.kind === "taken") return jsonNoStore({ code: "invalid_request", error: "Missing or invalid run" }, 400);
  if (claim.kind === "busy") return jsonNoStore({ code: "run_in_progress", runId: claim.runId }, 409);

  // Only a run that really starts counts.
  const limited = await limitBreakIt(request, guest.ownerHash);
  if (!limited.ok) {
    await dropClaim(guest.ownerHash, runId);
    log.set({ reason: `rate_limited_${limited.bucket}` });
    return rateLimitedResponse(limited);
  }
  const run = await runScenario(guest.ownerHash, runId);
  log.set({ outcome: run.status, reason: scenario });
  return jsonNoStore(run);
}
