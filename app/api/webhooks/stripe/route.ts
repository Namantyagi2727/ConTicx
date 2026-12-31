import { runLogged } from "@/lib/log";
import { handleStripeMessage } from "@/lib/stripe-messages";

// Stripe's messages. Everything happens in lib/stripe-messages.ts.
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return runLogged("webhook.receive", request, (log) => handleStripeMessage(request, log));
}
