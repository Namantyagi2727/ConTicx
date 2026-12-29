#!/usr/bin/env bash
# Checkout browser harness (test-only). Runs the REAL app with the two
# Stripe browser packages replaced by local stubs, against the local test Redis
# and Postgres and the tests' stand-in for Stripe. No real credentials and no
# traffic to Stripe.
#
#   tests/browser/checkout-harness/run.sh [APP_ORIGIN]   (default http://127.0.0.1:3000)
#   HARNESS_REF=<commit> exports that commit instead of HEAD (for example
#   "$(git stash create)" to include uncommitted tracked changes).
#
# Prerequisites: the test services are up (docker compose -f
# docker-compose.test.yml up -d --wait), ports 3000 and 38171-38172 are free. It
# empties the test Redis and test Postgres, just as the test suite does.
#
# Safety: the app is run from a fresh `git archive` export of HEAD in a
# temporary directory (tracked files only, so never .env.local), with a clean
# environment (`env -i`) carrying only loopback endpoints and fake keys.
set -euo pipefail

APP_ORIGIN_VALUE="${1:-http://127.0.0.1:3000}"
ROOT="$(git rev-parse --show-toplevel)"
WORK="${HARNESS_DIR:-$(mktemp -d)}"
echo "harness export: $WORK"

git -C "$ROOT" archive "${HARNESS_REF:-HEAD}" | tar -x -C "$WORK"
cp "$WORK/tests/browser/checkout-harness/next.config.harness.ts" "$WORK/next.config.ts"
(cd "$WORK" && npm ci --no-audit --no-fund >/dev/null)

cd "$WORK"
npx tsx tests/browser/checkout-harness/fake-provider.ts &
FAKE_PID=$!
cleanup() {
  kill "$FAKE_PID" 2>/dev/null || true
  # Only the copy this script made itself, never a folder you named.
  if [ -z "${HARNESS_DIR:-}" ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT
# Ctrl+C or a stop signal must go through the cleanup too.
trap 'exit 130' INT TERM

env -i PATH="$PATH" HOME="$HOME" \
  UPSTASH_REDIS_REST_URL=http://127.0.0.1:38079 \
  UPSTASH_REDIS_REST_TOKEN=conticx_test_token \
  DATABASE_URL=postgres://conticx_app_test:conticx_test_app@127.0.0.1:38077/conticx_test \
  STRIPE_API_BASE=http://127.0.0.1:38171 \
  STRIPE_SECRET_KEY=sk_test_harness_fake_key \
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_harness_fake_key \
  STRIPE_WEBHOOK_SECRET=whsec_harness_fake \
  APP_ORIGIN="$APP_ORIGIN_VALUE" \
  CONTICX_MODE=full \
  NEXT_TELEMETRY_DISABLED=1 \
  npx next dev -p 3000
