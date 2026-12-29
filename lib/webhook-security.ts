// Authentication for Stripe's webhooks, and the bounded raw-body read it needs.
// The check itself is Stripe's own (their package): an HMAC over the exact
// bytes plus a timestamp, five minutes of tolerance. Nothing is read from the
// body before it passes.

import Stripe from "stripe";

export const WEBHOOK_SIGNATURE_HEADER = "stripe-signature";

export type WebhookCheck =
  | { ok: true; event: Stripe.Event }
  | { ok: false; reason: "no_secret" | "missing" | "invalid" | "malformed_body" };

export function verifyWebhook(
  rawBody: Buffer,
  signatureHeader: string | null,
  secret: string | undefined
): WebhookCheck {
  // Without a secret nothing can be verified: a server fault, not a bad call.
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!signatureHeader) return { ok: false, reason: "missing" };
  try {
    return { ok: true, event: Stripe.webhooks.constructEvent(rawBody, signatureHeader, secret) };
  } catch (err) {
    // The signature is checked before the JSON is parsed, so a parse error
    // means an authentic but unreadable body.
    return { ok: false, reason: err instanceof SyntaxError ? "malformed_body" : "invalid" };
  }
}

// Reads the request body as raw bytes with an upper bound, so a hostile or
// buggy sender cannot force the handler to buffer an unbounded body. A
// declared Content-Length over the limit is rejected up front; otherwise
// the stream is read and aborted the moment it exceeds the cap. Returns the
// exact bytes, or null when the body is too large (the caller responds
// 413). Reads the body exactly once; the caller reuses the returned buffer
// for both the HMAC and the JSON parse.
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Buffer | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) return null;
  }

  const stream = request.body;
  if (!stream) {
    const buf = Buffer.from(await request.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
