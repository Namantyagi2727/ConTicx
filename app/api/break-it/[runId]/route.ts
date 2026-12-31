import { bookingUnavailable } from "@/lib/app-mode";
import { readRun } from "@/lib/break-it";
import { authenticateGuest } from "@/lib/guest-session";
import { runLogged } from "@/lib/log";
import { isValidAttemptId, jsonNoStore, sessionRequired } from "@/lib/order-access";
import { limitBreakItRead, rateLimitedResponse } from "@/lib/rate-limit";

// One of the visitor's own runs, also while it is going. Unknown, too old and
// somebody else's all get the same 404.
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  return runLogged("break_it.read", request, async () => {
    const unavailable = bookingUnavailable();
    if (unavailable) return unavailable;
    const guest = await authenticateGuest(request);
    if (!guest) return sessionRequired();
    const limited = await limitBreakItRead(request, guest.ownerHash);
    if (!limited.ok) return rateLimitedResponse(limited);
    const { runId } = await params;
    const run = isValidAttemptId(runId) ? await readRun(guest.ownerHash, runId) : null;
    return run ? jsonNoStore(run) : jsonNoStore({ error: "Run not found" }, 404);
  });
}
