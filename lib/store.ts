// Orders and tier inventory counters live in Upstash Redis, not
// in-memory. This is deliberately split from lib/events.ts, which
// stays a hardcoded module:
//
//   - Orders and inventory are read-modify-write state that changes
//     on every purchase, and must be visible to every serverless
//     instance handling this app — a Stripe webhook can land on
//     a completely different instance than the one that created the
//     order, so anything kept in that instance's process memory would
//     silently never see the update. Shared storage is a hard
//     requirement here, not an optimization.
//   - The event catalog is static and read-only. There's nothing to
//     synchronize, so a database round trip would only add latency
//     for no correctness benefit.
//
// Orders are stored as a single JSON value keyed by order id. Inventory
// is a plain Redis integer per (eventId, tierName).
//
// Phase 1B.1 — atomicity. The business operations that mutate this
// state (reserve-and-create, status transitions + inventory release,
// payment-id attachment) run as Redis-side Lua scripts, not as separate
// read/check/write round trips in application code. A single script
// executes with nothing else interleaved, so two competing requests
// cannot both pass the same check before either writes. Each script
// validates its inputs, key types, and transition preconditions BEFORE
// any write — a Lua script is NOT a transaction that rolls back, so a
// write that runs before a later error is not undone; the discipline is
// to check first and write last. See reserveAndCreateOrder /
// transitionOrder / attachPaymentId below.

import { redis } from "./redis";
import { isPracticeEvent } from "./break-it-scenarios";
import { errorKind, logEvent } from "./log";
import {
  cancelPayment,
  listRefunds,
  retrievePayment,
  type ProviderPayment,
  type ProviderRefund,
  type RetrievePaymentResult,
} from "./stripe";
import { closePaymentOrder, readPaymentOrder, tierHasOrders } from "./payment-orders";
import {
  DEMAND_WINDOW_SECONDS,
  HOLD_EXPIRY_BATCH_SIZE,
  HOLD_EXPIRY_BUDGET_WINDOW_MS,
  HOLD_EXPIRY_MIN_CALL_MS,
  HOLD_EXPIRY_PROVIDER_BUDGET_MS,
  MAX_INVENTORY,
  WEBHOOK_EVENT_TTL_SECONDS,
} from "./constants";
import { installationMatches } from "./installation";
import { bookPaidPayment } from "./ledger-sync";
import { bindPaymentToOrder, decideFromStatus, type Decision } from "./payment-policy";
import type { Order, OrderStatus } from "./types";
import { redisKeyPrefix, rk } from "./redis-keys";

// ZSET of still-pending order ids, scored by holdExpiresAt. Lets reap
// find "which holds expired" with a single ZRANGE instead of scanning
// every order key (Redis has no cheap way to list all order:* keys).
function pendingHoldsKey() {
  return rk("pending_holds");
}

function orderKey(id: string) {
  return rk(`order:${id}`);
}

function inventoryKey(eventId: string, tierName: string) {
  return rk(`inventory:${eventId}:${tierName}`);
}

// Persistent evidence that a tier's inventory was initialized. Set once,
// atomically, the first time a tier is seeded, and never deleted by the
// app. It lets us tell a genuinely new tier (no counter AND no init
// record) apart from a tier whose counter was lost out-of-band (no
// counter BUT init record present) — an absent counter alone cannot.
function inventoryInitKey(eventId: string, tierName: string) {
  return rk(`inventory_init:${eventId}:${tierName}`);
}

function demandKey(eventId: string) {
  return rk(`demand:${eventId}`);
}

// Durable "needs human/later reconciliation" record for one order, carrying
// a bounded non-sensitive reason and a timestamp. A SEPARATE key (not a
// field on the order) so recording it never does a whole-order stale write
// and never touches inventory. Persistent on purpose — it is a backlog item
// the recovery phase owns, not a transient marker.
function reconcileKey(id: string) {
  return rk(`reconcile:${id}`);
}

// ZSET of every order id that currently has a reconciliation flag, scored by
// when it was (last) flagged. Written atomically with the flag, so unresolved
// work stays enumerable (ZRANGE) after it leaves the pending-holds index —
// a per-order key alone could only be found by scanning the keyspace.
function reconcileIndexKey() {
  return rk("reconcile_needed");
}

// Per-guest index of the orders that guest created (Phase 1B.4), scored by
// createdAt. Written only inside RESERVE_AND_CREATE_SCRIPT, in the same step
// as the order and its owner, so the My Tickets listing reads a guest's own
// orders without scanning the keyspace.
function guestOrdersKey(ownerHash: string) {
  return rk(`guest_orders:${ownerHash}`);
}

// Per-guest booking-attempt record (Phase 1B.5): binds one attempt id to one
// order and its canonical request. Written only inside
// RESERVE_AND_CREATE_SCRIPT and never expires — an attempt must not lapse
// while its order (and any unresolved payment) still exists, or a retry
// could be recreated as a fresh booking. Scoped by owner hash, so another
// guest presenting the same attempt id addresses a different record.
function bookingAttemptKey(ownerHash: string, attemptId: string) {
  return rk(`booking_attempt:${ownerHash}:${attemptId}`);
}

// ---------------------------------------------------------------------------
// Atomic Redis-side operations (Lua). KEYS are passed explicitly so the
// key layout stays visible here, and every branch that could fail is
// evaluated before the first write.
// ---------------------------------------------------------------------------

// reserve-and-create: validate quantity, initialize the counter on first
// touch only, check availability, then (and only then) decrement
// inventory, persist the order JSON, and index its hold — together.
// Insufficient inventory leaves no inventory mutation, no order, and no
// hold entry.
//
// Phase 1B.4: the order MUST carry its guest owner (ownerHash, 64 lowercase
// hex), which is written in the same step as the order itself and indexed
// in the owner's order list (KEYS[5], guest_orders:<ownerHash>). Ownership
// is never attached afterwards, and a replay under a different owner — or
// against a legacy order that has no owner — is a CONFLICT with no write.
//
// Phase 1B.5: the order MUST also carry its booking attempt (attemptId, a
// UUID) and the date of the show it was sold for (eventDate), because the
// catalogue's dates move. The attempt record (KEYS[6],
// booking_attempt:<ownerHash>:<attemptId>) is written in the same step and
// never expires. When the attempt is already bound to another order, the
// script returns that order instead of booking again: ATTEMPT_EXISTS if the
// canonical request (event, tier, quantity) matches, ATTEMPT_CONFLICT if
// not — either way with no write. Pricing, timestamps, hold expiry, and the
// payment identity therefore always come from the ORIGINAL order.
//
// Returns: {'OK', remaining} | {'SOLD_OUT', remaining} | {'EXISTS', status}
//        | {'CONFLICT', status} | {'ATTEMPT_EXISTS', orderId}
//        | {'ATTEMPT_CONFLICT', orderId} | {'LOST'} | {'UNSEEDED'} | {'ERR', reason}
const RESERVE_AND_CREATE_SCRIPT = `
local invKey = KEYS[1]
local orderKey = KEYS[2]
local holdsKey = KEYS[3]
local initKey = KEYS[4]
local ownerIndexKey = KEYS[5]
local attemptKey = KEYS[6]
local orderJson = ARGV[1]
local total = tonumber(ARGV[2])
local maxInv = tonumber(ARGV[3])
-- Key namespace (lib/redis-keys.ts); '' when unset.
local ns = ARGV[4] or ''
-- Seconds after which Redis forgets this order and its tier; 0 is never.
local ttl = tonumber(ARGV[5]) or 0
-- '1' once the caller has checked that Postgres knows no order for this tier.
local maySeed = ARGV[6] == '1'

if not orderJson or orderJson == '' then return {'ERR', 'bad_order'} end
if not maxInv or maxInv < 1 then return {'ERR', 'bad_max'} end
-- Capacity must be a non-negative integer within the explicit safe bound.
if not total or total ~= math.floor(total) or total < 0 or total > maxInv then
  return {'ERR', 'bad_total'}
end

local okIn, incoming = pcall(cjson.decode, orderJson)
if not okIn or type(incoming) ~= 'table' then return {'ERR', 'bad_order_json'} end
local orderId = incoming['id']
local qty = incoming['quantity']
local holdExpiresAt = tonumber(incoming['holdExpiresAt'])
local eventId = incoming['eventId']
local tierName = incoming['tierName']
local currency = incoming['currency']
local unitPrice = tonumber(incoming['unitPriceCents'])
local fee = tonumber(incoming['feeCents'])
local amount = tonumber(incoming['amountCents'])
local owner = incoming['ownerHash']
local createdAt = tonumber(incoming['createdAt'])
if not orderId or orderId == '' then return {'ERR', 'bad_order_id'} end
-- Owner must be a SHA-256 hex digest, and the index key must be that
-- owner's: a caller cannot index an order under someone else's list.
if type(owner) ~= 'string' or #owner ~= 64 or not string.match(owner, '^[0-9a-f]+$') then
  return {'ERR', 'bad_owner'}
end
if ownerIndexKey ~= ns .. 'guest_orders:' .. owner then return {'ERR', 'bad_owner_index'} end
if not createdAt then return {'ERR', 'bad_created_at'} end
-- Booking attempt: a lowercase UUID, and the attempt key must be this
-- owner's record for it (attempts are scoped per guest).
local attemptId = incoming['attemptId']
if type(attemptId) ~= 'string' or #attemptId ~= 36 or not string.match(attemptId, '^[0-9a-f-]+$') then
  return {'ERR', 'bad_attempt'}
end
if attemptKey ~= ns .. 'booking_attempt:' .. owner .. ':' .. attemptId then return {'ERR', 'bad_attempt_key'} end
-- The show date this order was sold for; the catalogue's date moves.
if type(incoming['eventDate']) ~= 'string' or incoming['eventDate'] == '' then
  return {'ERR', 'bad_event_date'}
end
-- Quantity must be a POSITIVE INTEGER within the safe bound: a value Lua
-- could parse numerically (e.g. 1.5) is not enough — DECRBY needs a whole
-- number and the result must stay in range.
if type(qty) ~= 'number' or qty ~= math.floor(qty) or qty < 1 or qty > maxInv then
  return {'ERR', 'bad_quantity'}
end
if not holdExpiresAt then return {'ERR', 'bad_hold'} end

-- Type-check every key we may write BEFORE any mutation, so a corrupt
-- key surfaces as an error rather than a partial write (Lua does not roll
-- back writes that ran before a later error).
local invType = redis.call('TYPE', invKey).ok
if invType ~= 'string' and invType ~= 'none' then return {'ERR', 'inv_type'} end
local holdsType = redis.call('TYPE', holdsKey).ok
if holdsType ~= 'zset' and holdsType ~= 'none' then return {'ERR', 'holds_type'} end
local ownerIndexType = redis.call('TYPE', ownerIndexKey).ok
if ownerIndexType ~= 'zset' and ownerIndexType ~= 'none' then return {'ERR', 'owner_index_type'} end
local attemptType = redis.call('TYPE', attemptKey).ok
if attemptType ~= 'string' and attemptType ~= 'none' then return {'ERR', 'attempt_type'} end

-- Replay / order-id collision guard. Never overwrite an existing order,
-- reset its status, recreate its hold, or decrement again. A matching
-- resubmission of the same booking returns EXISTS with the order's
-- CURRENT status (the existing-operation result); a different booking
-- under the same id is a CONFLICT. Either way: no mutation.
local existingRaw = redis.call('GET', orderKey)
if existingRaw then
  local okEx, existing = pcall(cjson.decode, existingRaw)
  if not okEx or type(existing) ~= 'table' then return {'ERR', 'bad_existing_json'} end
  -- Immutable booking fields compared on replay. Differing currency or
  -- any part of the pricing breakdown (unit price / fee / total) is a
  -- CONFLICT, never a matching result — even when the totals coincide.
  -- Timestamps (createdAt) and holdExpiresAt are deliberately NOT
  -- compared: they belong to the original attempt and are retained from
  -- the stored order (EXISTS returns without overwriting), so a matching
  -- retry preserves the original hold window, progressed status, and any
  -- payment association.
  --
  -- The owner is part of the comparison: the same booking replayed by a
  -- DIFFERENT guest is a CONFLICT, so an existing order (including a legacy
  -- one with no owner) can never be claimed through a replay.
  local sameBooking =
    existing['ownerHash'] == owner and
    existing['eventId'] == eventId and
    existing['tierName'] == tierName and
    existing['currency'] == currency and
    tonumber(existing['quantity']) == qty and
    tonumber(existing['unitPriceCents']) == unitPrice and
    tonumber(existing['feeCents']) == fee and
    tonumber(existing['amountCents']) == amount
  if sameBooking then
    return {'EXISTS', tostring(existing['status'])}
  end
  return {'CONFLICT', tostring(existing['status'])}
end

-- Booking-attempt replay. The attempt is already bound to an order (under a
-- different order id, or the order-id check above would have answered):
-- return that order, never book again. Only the canonical client request
-- is compared; the bound order keeps its original server-side pricing.
if attemptType == 'string' then
  local okA, attempt = pcall(cjson.decode, redis.call('GET', attemptKey))
  if not okA or type(attempt) ~= 'table' or type(attempt['orderId']) ~= 'string' then
    return {'ERR', 'bad_attempt_json'}
  end
  if attempt['eventId'] == eventId and attempt['tierName'] == tierName
      and tonumber(attempt['quantity']) == qty then
    return {'ATTEMPT_EXISTS', attempt['orderId']}
  end
  return {'ATTEMPT_CONFLICT', attempt['orderId']}
end

-- Availability WITHOUT mutation, distinguishing a genuinely new tier from
-- a lost counter. counter present -> use it; counter absent + init record
-- present -> LOST (initialized before, counter now gone: refuse, do not
-- reseed); neither present -> genuinely new (seed on the reserving path).
local remaining
local needSeed = false
if invType == 'string' then
  -- The counter must be a CANONICAL non-negative integer string that
  -- Redis integer ops accept — not merely something tonumber parses.
  -- This rejects corrupt values like "1.5", "1.0", "1e2", or a
  -- leading-zero form like "01" (Redis integer parsing rejects leading
  -- zeros; only "0" itself is a zero) instead of silently normalizing
  -- them, and it is not reseeded. Lua patterns have no alternation, so
  -- "canonical" is: exactly "0", or 1-9 then any digits.
  local cs = redis.call('GET', invKey)
  if type(cs) ~= 'string' or not (cs == '0' or string.match(cs, '^[1-9]%d*$')) then
    return {'ERR', 'inv_nan'}
  end
  remaining = tonumber(cs)
  if not remaining or remaining > maxInv then return {'ERR', 'inv_range'} end
else
  if redis.call('EXISTS', initKey) == 1 then
    return {'LOST'}
  end
  if not maySeed then return {'UNSEEDED'} end
  remaining = total
  needSeed = true
end

if remaining < qty then
  return {'SOLD_OUT', remaining}
end

-- Writes only below this line. Every key was type-checked above, so none
-- of these can error midway and strand a partial write.
if needSeed then
  redis.call('SET', initKey, total)
  redis.call('SET', invKey, total)
end
local after = redis.call('DECRBY', invKey, qty)
redis.call('SET', orderKey, orderJson)
redis.call('ZADD', holdsKey, holdExpiresAt, orderId)
redis.call('ZADD', ownerIndexKey, createdAt, orderId)
redis.call('SET', attemptKey, cjson.encode({
  orderId = orderId, eventId = eventId, tierName = tierName, quantity = qty, createdAt = createdAt
}))
if ttl > 0 then
  for _, key in ipairs({invKey, initKey, orderKey, ownerIndexKey, attemptKey}) do
    redis.call('EXPIRE', key, ttl)
  end
end
return {'OK', after}
`;

// guarded status transition (compare-and-set) with its inventory effect.
// Applies ONLY when the order is currently in the expected 'from' state;
// if it is already in the 'to' state the call is an idempotent no-op
// (NOOP), and any other state is an incompatible transition (CONFLICT).
// Status change, hold removal, and the optional inventory release happen
// together, so a retried or concurrent caller can never apply the
// inventory effect twice.
//
// Returns: {'OK', prevStatus} | {'NOOP', curStatus} | {'CONFLICT', curStatus}
//        | {'HAS_PAYMENT'} | {'NOT_FOUND'} | {'ERR', reason}
const TRANSITION_SCRIPT = `
local orderKey = KEYS[1]
local invKey = KEYS[2]
local holdsKey = KEYS[3]
local orderId = ARGV[1]
local expectedFrom = ARGV[2]
local toStatus = ARGV[3]
local release = ARGV[4] == '1'
local maxInv = tonumber(ARGV[5])
-- Phase 1B.5: when set, refuse to transition an order that already has a
-- confirmed payment attached (HAS_PAYMENT) — a stale request that saw a
-- definitive provider rejection must not fail an order whose payment
-- another request has since confirmed.
local requireNoPaymentId = ARGV[6] == '1'

if not maxInv or maxInv < 1 then return {'ERR', 'bad_max'} end

local raw = redis.call('GET', orderKey)
if not raw then return {'NOT_FOUND'} end
local ok, order = pcall(cjson.decode, raw)
if not ok or type(order) ~= 'table' then return {'ERR', 'bad_order_json'} end

local cur = order['status']
if cur == toStatus then return {'NOOP', tostring(cur)} end
if cur ~= expectedFrom then return {'CONFLICT', tostring(cur)} end
if requireNoPaymentId then
  local pid = order['paymentId']
  if pid ~= nil and pid ~= cjson.null and pid ~= '' then return {'HAS_PAYMENT'} end
end

-- Validate every key we will write BEFORE mutating. We always ZREM the
-- hold, so the hold index must be a zset (or absent). For a releasing
-- transition, the counter must EXIST and hold a number: a missing counter
-- means the tier was initialized (this order was reserved) but its
-- counter is now gone, so we refuse rather than recreate it from
-- incomplete accounting via INCRBY.
local holdsType = redis.call('TYPE', holdsKey).ok
if holdsType ~= 'zset' and holdsType ~= 'none' then return {'ERR', 'holds_type'} end

local qty
if release then
  -- The released quantity (from the stored order) must be a POSITIVE
  -- INTEGER within the safe bound — rejecting zero/fractional/out-of-range
  -- stored quantities before INCRBY.
  qty = order['quantity']
  if type(qty) ~= 'number' or qty ~= math.floor(qty) or qty < 1 or qty > maxInv then
    return {'ERR', 'bad_quantity'}
  end
  -- The counter must EXIST and be a canonical non-negative integer string
  -- (a missing counter here means a lost counter: refuse, don't recreate).
  -- And the result must not exceed the safe bound, so INCRBY cannot
  -- overflow. "Canonical" rejects leading-zero forms like "01" that Redis
  -- integer ops reject; only "0" itself is a zero.
  if redis.call('TYPE', invKey).ok ~= 'string' then return {'ERR', 'inv_missing'} end
  local cs = redis.call('GET', invKey)
  if not (cs == '0' or string.match(cs, '^[1-9]%d*$')) then return {'ERR', 'inv_nan'} end
  local curCount = tonumber(cs)
  if not curCount or curCount > maxInv then return {'ERR', 'inv_range'} end
  if curCount + qty > maxInv then return {'ERR', 'inv_overflow'} end
end

-- Writes only below this line; every key above was validated, so none of
-- these can error midway and strand a partial write.
order['status'] = toStatus
redis.call('SET', orderKey, cjson.encode(order), 'KEEPTTL')
redis.call('ZREM', holdsKey, orderId)
if release then
  redis.call('INCRBY', invKey, qty)
end
return {'OK', tostring(cur)}
`;

// A booked sale: the order is paid, and as many tickets are returned as
// Postgres says. The number of returned tickets only goes up, and only the
// difference frees seats, so a late, repeated or older call changes nothing.
// An order returned before this runs for the first time is never paid with
// all its tickets, not even for a moment.
//
// Returns: {'OK', status} | {'NOOP', status} | {'CONFLICT', status}
//        | {'NOT_FOUND'} | {'ERR', reason}
const APPLY_PAID_SCRIPT = `
local orderKey = KEYS[1]
local invKey = KEYS[2]
local holdsKey = KEYS[3]
local orderId = ARGV[1]
local returned = tonumber(ARGV[2])
local maxInv = tonumber(ARGV[3])

if not maxInv or maxInv < 1 then return {'ERR', 'bad_max'} end
local raw = redis.call('GET', orderKey)
if not raw then return {'NOT_FOUND'} end
local ok, order = pcall(cjson.decode, raw)
if not ok or type(order) ~= 'table' then return {'ERR', 'bad_order_json'} end

local qty = order['quantity']
if type(qty) ~= 'number' or qty ~= math.floor(qty) or qty < 1 or qty > maxInv then
  return {'ERR', 'bad_quantity'}
end
if not returned or returned ~= math.floor(returned) or returned < 0 or returned > qty then
  return {'ERR', 'bad_returned'}
end
local cur = order['status']
if cur ~= 'pending' and cur ~= 'succeeded' and cur ~= 'refunded' then
  return {'CONFLICT', tostring(cur)}
end

local before = order['ticketsReturned']
if before == nil or before == cjson.null then before = 0 end
if type(before) ~= 'number' or before ~= math.floor(before) or before < 0 or before > qty then
  return {'ERR', 'bad_tickets_returned'}
end
local target = math.max(before, returned)
local free = target - before
local status = 'succeeded'
if target == qty then status = 'refunded' end
if free == 0 and cur == status then return {'NOOP', status} end

local holdsType = redis.call('TYPE', holdsKey).ok
if holdsType ~= 'zset' and holdsType ~= 'none' then return {'ERR', 'holds_type'} end
if free > 0 then
  if redis.call('TYPE', invKey).ok ~= 'string' then return {'ERR', 'inv_missing'} end
  local cs = redis.call('GET', invKey)
  if not (cs == '0' or string.match(cs, '^[1-9]%d*$')) then return {'ERR', 'inv_nan'} end
  local curCount = tonumber(cs)
  if not curCount or curCount > maxInv then return {'ERR', 'inv_range'} end
  if curCount + free > maxInv then return {'ERR', 'inv_overflow'} end
end

-- Writes only below this line; everything above was checked first.
order['status'] = status
order['ticketsReturned'] = target
redis.call('SET', orderKey, cjson.encode(order), 'KEEPTTL')
redis.call('ZREM', holdsKey, orderId)
if free > 0 then redis.call('INCRBY', invKey, free) end
return {'OK', status}
`;

// payment-id attachment: set ONLY the paymentId field on whatever the
// current stored order is. Never rewrites status or re-adds a hold (so
// it cannot resurrect a resolved order), treats re-attaching the same id
// as a no-op, and refuses to overwrite a different id.
//
// Returns: {'OK'} | {'NOOP'} | {'CONFLICT', existing} | {'NOT_FOUND'}
//        | {'ERR', reason}
const ATTACH_PAYMENT_SCRIPT = `
local orderKey = KEYS[1]
local paymentId = ARGV[1]

if not paymentId or paymentId == '' then return {'ERR', 'bad_payment_id'} end

local raw = redis.call('GET', orderKey)
if not raw then return {'NOT_FOUND'} end
local ok, order = pcall(cjson.decode, raw)
if not ok or type(order) ~= 'table' then return {'ERR', 'bad_order_json'} end

local existing = order['paymentId']
if existing == paymentId then return {'NOOP'} end
if existing ~= nil and existing ~= cjson.null then return {'CONFLICT', tostring(existing)} end

order['paymentId'] = paymentId
redis.call('SET', orderKey, cjson.encode(order), 'KEEPTTL')
return {'OK'}
`;

// record a reconciliation flag, atomically with its index entry, optionally
// moving the order out of the pending-holds index in the same step.
//   mode 'record'  : SET flag + ZADD index. No order checks (used for flags
//                    written alongside a decision, e.g. a retained failed
//                    payment or a late conflict).
//   mode 'dequeue' : only while the order is still pending — and, when
//                    requireNoPaymentId is '1', still has NO payment id —
//                    SET flag + ZADD index + ZREM hold together. If the order
//                    is gone or no longer pending, just drop the stale hold
//                    (RESOLVED, no flag). If a payment id has been attached
//                    since the caller's read, change nothing (HAS_PAYMENT):
//                    this closes the stale-snapshot window between reading
//                    the order and acting on it.
// Because flag and dequeue are one script, a hold can never leave the
// pending index without its flag being recorded.
//
// Returns: {'FLAGGED'} | {'RESOLVED'} | {'HAS_PAYMENT'} | {'ERR', reason}
const RECORD_RECONCILE_SCRIPT = `
local orderKey = KEYS[1]
local holdsKey = KEYS[2]
local flagKey = KEYS[3]
local indexKey = KEYS[4]
local orderId = ARGV[1]
local flagJson = ARGV[2]
local at = tonumber(ARGV[3])
local mode = ARGV[4]
local requireNoPaymentId = ARGV[5] == '1'

if not orderId or orderId == '' then return {'ERR', 'bad_order_id'} end
if not flagJson or flagJson == '' then return {'ERR', 'bad_flag'} end
if not at then return {'ERR', 'bad_at'} end
if mode ~= 'record' and mode ~= 'dequeue' then return {'ERR', 'bad_mode'} end

local flagType = redis.call('TYPE', flagKey).ok
if flagType ~= 'string' and flagType ~= 'none' then return {'ERR', 'flag_type'} end
local indexType = redis.call('TYPE', indexKey).ok
if indexType ~= 'zset' and indexType ~= 'none' then return {'ERR', 'index_type'} end

if mode == 'dequeue' then
  local holdsType = redis.call('TYPE', holdsKey).ok
  if holdsType ~= 'zset' and holdsType ~= 'none' then return {'ERR', 'holds_type'} end
  local orderType = redis.call('TYPE', orderKey).ok
  if orderType == 'none' then
    redis.call('ZREM', holdsKey, orderId)
    return {'RESOLVED'}
  end
  if orderType ~= 'string' then return {'ERR', 'order_type'} end
  local ok, order = pcall(cjson.decode, redis.call('GET', orderKey))
  if not ok or type(order) ~= 'table' then return {'ERR', 'bad_order_json'} end
  if order['status'] ~= 'pending' then
    redis.call('ZREM', holdsKey, orderId)
    return {'RESOLVED'}
  end
  local pid = order['paymentId']
  if requireNoPaymentId and pid ~= nil and pid ~= cjson.null and pid ~= '' then
    return {'HAS_PAYMENT'}
  end
end

-- A flag about money stays until a person has looked: a later, lesser reason
-- must not replace it.
local keep = false
if flagType == 'string' then
  local okF, flag = pcall(cjson.decode, redis.call('GET', flagKey))
  if okF and type(flag) == 'table' and type(flag['reason']) == 'string' then
    keep = string.match(flag['reason'], '^money_') ~= nil
        or string.match(flag['reason'], '^conflict_succeeded') ~= nil
  end
end

-- Writes only below this line; every key was type-checked above.
if not keep then redis.call('SET', flagKey, flagJson) end
redis.call('ZADD', indexKey, at, orderId)
if mode == 'dequeue' then
  redis.call('ZREM', holdsKey, orderId)
end
return {'FLAGGED'}
`;

// read-only availability resolver. Counter present -> return it. Counter
// absent + init record present -> LOST (initialized before, counter now
// missing: refuse, no mutation). Neither present -> genuinely new tier,
// so seed the init record and counter together and return the total.
//
// Returns: {'OK', remaining} | {'LOST'} | {'UNSEEDED'} | {'ERR', reason}
const READ_AVAILABILITY_SCRIPT = `
local invKey = KEYS[1]
local initKey = KEYS[2]
local total = tonumber(ARGV[1])
local maxInv = tonumber(ARGV[2])
local maySeed = ARGV[3] == '1'
if not maxInv or maxInv < 1 then return {'ERR', 'bad_max'} end
if not total or total ~= math.floor(total) or total < 0 or total > maxInv then
  return {'ERR', 'bad_total'}
end

local invType = redis.call('TYPE', invKey).ok
if invType ~= 'string' and invType ~= 'none' then return {'ERR', 'inv_type'} end

if invType == 'string' then
  -- Reject (don't normalize) a counter that isn't a canonical non-negative
  -- integer string in range, e.g. "1.5", "1.0", "1e2", a leading-zero form
  -- like "01", or an overflow. "Canonical" is exactly "0", or 1-9 then any
  -- digits (Lua patterns have no alternation).
  local cs = redis.call('GET', invKey)
  if type(cs) ~= 'string' or not (cs == '0' or string.match(cs, '^[1-9]%d*$')) then
    return {'ERR', 'inv_nan'}
  end
  local v = tonumber(cs)
  if not v or v > maxInv then return {'ERR', 'inv_range'} end
  return {'OK', v}
end

if redis.call('EXISTS', initKey) == 1 then
  return {'LOST'}
end
if not maySeed then return {'UNSEEDED'} end

redis.call('SET', initKey, total)
redis.call('SET', invKey, total)
return {'OK', total}
`;

// Thrown when inventory state cannot be established safely — e.g. a tier
// that was initialized but whose counter is now missing. We surface this
// rather than silently resetting availability to full capacity.
export class InventoryStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryStateError";
  }
}

export type ReserveResult =
  | "created"
  | "sold_out"
  | "exists"
  | "conflict"
  | "attempt_exists"
  | "attempt_conflict"
  | "lost"
  | "error";
export type TransitionResult =
  | "applied"
  | "noop"
  | "conflict"
  | "has_payment"
  | "not_found"
  | "error";
export type AttachResult = "ok" | "noop" | "conflict" | "not_found" | "error";

async function evalScript(script: string, keys: string[], args: string[]): Promise<unknown[]> {
  const result = (await redis.eval(script, keys, args)) as unknown;
  return Array.isArray(result) ? result : [result];
}

function resultCode(result: unknown[]): string {
  return typeof result[0] === "string" ? result[0] : String(result[0]);
}

// Runs a script that may start a tier's seat counter at full capacity. Redis
// alone can't tell a new tier from one whose data was lost, so the script
// first answers UNSEEDED, and only if Postgres knows no order for the tier
// does it run again with permission to start the counter. Otherwise the
// answer is LOST: booking stops for a person instead of selling seats twice.
async function evalWithSeedCheck(
  script: string,
  keys: string[],
  args: string[],
  eventId: string,
  tierName: string
): Promise<unknown[]> {
  const first = await evalScript(script, keys, [...args, "0"]);
  if (resultCode(first) !== "UNSEEDED") return first;
  if (await tierHasOrders(eventId, tierName)) {
    // Either the counter was lost, or another first buyer started it and wrote
    // their row between our two questions. Redis knows by now.
    const again = await evalScript(script, keys, [...args, "0"]);
    return resultCode(again) === "UNSEEDED" ? ["LOST"] : again;
  }
  return evalScript(script, keys, [...args, "1"]);
}

// Raw read, no reap side effect. Used internally by the transition
// helpers and by reap itself — both already know a fresh reap pass
// doesn't need to run again on their behalf, and going through the
// public getOrder (which reaps first) would deadlock reap, which awaits
// these helpers.
async function readOrder(id: string): Promise<Order | undefined> {
  const order = await redis.get<Order>(orderKey(id));
  return order ?? undefined;
}

// Lazy hold expiry. For each expired pending hold, resolve its fate from
// AUTHORITATIVE provider evidence, never from a clock or an HTTP code:
// retrieve the payment, bind it, and apply the single transition its status
// justifies (via the shared policy). A payment still in a cancellable state
// gets ONE bounded cancellation attempt followed by a re-read — a cancel
// 400 / non-success / timeout never itself produces succeeded or released
// (the INV-01 fix). Inconclusive outcomes retain the allocation and are
// flagged rather than guessed. A hold whose payment id was never saved cannot
// be paid: it is closed in Postgres and released.
//
// Single-flight (reapInFlight) is kept as a per-instance OPTIMISATION so
// one request's concurrent callers (e.g. GA + VIP availability read in
// parallel) share one pass. Correctness does NOT depend on it: every
// release is a guarded atomic pending->terminal transition, so two passes
// (here or on different instances) that both see the same hold apply the
// inventory effect at most once.
let reapInFlight: Promise<void> | null = null;

// ---------------------------------------------------------------------------
// Provider-time budget for request-triggered expiry (see the constants for
// the rationale). The budget window is per instance and is SHARED by every
// expiry pass that starts within it, so the several passes one request can
// trigger draw on one budget rather than each getting a fresh one. Only time
// spent inside provider calls is charged; Redis and other overhead are not,
// so this is a provider-work bound, not an end-to-end deadline.
// ---------------------------------------------------------------------------

interface ProviderBudgetWindow {
  startedAt: number;
  spentMs: number;
}

let providerBudgetWindow: ProviderBudgetWindow | null = null;

function expiryProviderBudgetMs(): number {
  const raw = Number(process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : HOLD_EXPIRY_PROVIDER_BUDGET_MS;
}

function currentBudgetWindow(now: number): ProviderBudgetWindow {
  if (
    !providerBudgetWindow ||
    now - providerBudgetWindow.startedAt >= HOLD_EXPIRY_BUDGET_WINDOW_MS
  ) {
    providerBudgetWindow = { startedAt: now, spentMs: 0 };
  }
  return providerBudgetWindow;
}

// Starts a fresh budget window. For the daily check and for tests; a buyer's
// request never calls it.
export function resetExpiryBudgetWindow(): void {
  providerBudgetWindow = null;
}

// Runs one provider call under the remaining budget: refuses to START it
// when fewer than HOLD_EXPIRY_MIN_CALL_MS remain, otherwise caps its timeout
// at the remaining budget and charges the wall time it actually took.
async function withProviderBudget<T>(
  call: (timeoutMs: number) => Promise<T>
): Promise<{ started: false } | { started: true; value: T }> {
  const window = currentBudgetWindow(Date.now());
  const remaining = expiryProviderBudgetMs() - window.spentMs;
  if (remaining < HOLD_EXPIRY_MIN_CALL_MS) return { started: false };
  const startedAt = Date.now();
  try {
    return { started: true, value: await call(remaining) };
  } finally {
    window.spentMs += Date.now() - startedAt;
  }
}

async function reapExpiredHolds(): Promise<void> {
  if (reapInFlight) return reapInFlight;

  reapInFlight = (async () => {
    const now = Date.now();
    // Bounded batch, oldest-expired first. A large backlog or a provider
    // outage is worked off across many passes; one request never processes
    // every expired order.
    const expiredIds = await redis.zrange<string[]>(pendingHoldsKey(), "-inf", now, {
      byScore: true,
      offset: 0,
      count: HOLD_EXPIRY_BATCH_SIZE,
    });

    if (expiredIds.length === 0) return;
    // With another account's key every payment would look unknown, so settle
    // nothing until the settings are known to belong together.
    if (!(await installationIsOurs())) return;

    for (const orderId of expiredIds) {
      let outcome: HoldOutcome;
      try {
        outcome = await reconcileExpiredHold(orderId);
      } catch (err) {
        // A failure part-way through one hold (Redis unavailable, or the
        // reconciliation flag could not be recorded) is NOT treated as
        // handled: a hold only ever leaves the pending index together with
        // its recorded flag, so it stays discoverable there and a later pass
        // retries it. Logged by error class only: an error message can embed
        // Redis command arguments (an order JSON with its owner hash).
        logEvent("error", "expiry.hold_left_pending", { orderId, errorKind: errorKind(err) });
        // Behind the others, so holds that keep failing can't block the queue.
        await deferHold(orderId).catch(() => {});
        continue;
      }
      // Budget exhausted: start no more provider work this pass. Every hold
      // not yet reached stays in the index, untouched, for a later pass.
      if (outcome === "budget_exhausted") break;
    }
  })();

  try {
    await reapInFlight;
  } finally {
    reapInFlight = null;
  }
}

// Null, "not known yet", when the budget is used up: the hold then waits.
async function refundsWithinBudget(paymentId: string): Promise<ProviderRefund[] | null> {
  const read = await withProviderBudget((timeoutMs) => listRefunds(paymentId, { timeoutMs }));
  return read.started ? read.value : null;
}

async function installationIsOurs(): Promise<boolean> {
  try {
    const check = await withProviderBudget((timeoutMs) => installationMatches({ timeoutMs }));
    if (!check.started) return false;
    if (check.value) return true;
    logEvent("error", "expiry.installation_mismatch");
  } catch (err) {
    logEvent("error", "expiry.installation_check_failed", { errorKind: errorKind(err) });
  }
  return false;
}

type HoldOutcome = "continue" | "budget_exhausted";

// Resolves one expired hold, or leaves it safely retained. Every exit is one
// of: resolved by an atomic transition (which removes the hold); moved to the
// reconciliation index atomically with its flag (retainAndDequeue); kept in
// the pending index for a later pass (deferHold, or untouched when the
// budget ran out). Nothing here releases inventory without authoritative,
// bound provider evidence.
async function reconcileExpiredHold(orderId: string): Promise<HoldOutcome> {
  const order = await readOrder(orderId);
  if (!order) {
    // The order's data is gone. It may have been paid, so a person must look.
    await flagForReconciliation(orderId, "order_missing");
    await redis.zrem(pendingHoldsKey(), orderId);
    return "continue";
  }
  if (order.status !== "pending") {
    // Already resolved elsewhere (a webhook or another pass) — drop it so we
    // stop re-checking.
    await redis.zrem(pendingHoldsKey(), orderId);
    return "continue";
  }

  // (A) No payment id in Redis. Postgres decides: closing the order succeeds
  // only if no payment id was ever saved, and once closed none can be. The
  // buyer gets a payment's secret only after its id is saved, so a closed
  // order cannot be paid and its seats are free. If an id was saved but not
  // copied here (a crash in between), copy it and carry on as usual. If
  // Postgres does not answer this throws, and the hold stays for a later pass.
  let paymentId = order.paymentId;
  if (!paymentId) {
    if ((await closePaymentOrder(order)) === "closed") {
      const freed = await transitionOrder(orderId, "pending", "expired", true, { requireNoPaymentId: true });
      if (freed === "error") await retainAndDequeue(orderId, "expiry_release_failed");
      if (freed === "has_payment") await flagForReconciliation(orderId, "closed_order_has_payment");
      return "continue";
    }
    paymentId = (await readPaymentOrder(orderId))?.paymentId ?? undefined;
    if (!paymentId || (await attachPaymentId(orderId, paymentId)) === "conflict") {
      await retainAndDequeue(orderId, "payment_attach_conflict");
      return "continue";
    }
    order.paymentId = paymentId;
  }

  // (B) Reconcile against authoritative provider state.
  const firstRead = await withProviderBudget((timeoutMs) =>
    retrievePayment(paymentId, { timeoutMs })
  );
  if (!firstRead.started) return "budget_exhausted";
  const first = await reconcileKnownOrder(order, firstRead.value);
  if (first.result === "paid" || first.result === "released") return "continue";
  if (first.result === "transient") {
    // Provider unavailable: keep for a later pass, behind earlier holds.
    await deferHold(orderId);
    return "continue";
  }
  if (first.result === "unmatched_money" || first.result === "conflict") {
    // applyDecision already recorded the flag (and index entry).
    await redis.zrem(pendingHoldsKey(), orderId);
    return "continue";
  }
  if (first.result !== "not_final") {
    // mismatch / unknown_payment / not_ready for an order that has a payment
    // id: an anomaly. Retain, flag, and move to the reconciliation index.
    await retainAndDequeue(orderId, reconcileResultReason(first));
    return "continue";
  }

  // (C) Still non-terminal: attempt ONE cancellation, then re-read. The
  // cancel response never decides the outcome; only the authoritative
  // re-read does.
  const cancel = await withProviderBudget((timeoutMs) => cancelPayment(paymentId, { timeoutMs }));
  if (!cancel.started) return "budget_exhausted";
  if (cancel.value === "unknown") {
    // Timeout / transport failure: we cannot tell whether the provider
    // received or processed the cancellation. Retain the allocation, record
    // it, and keep the hold eligible for a later lazy pass (a later read CAN
    // produce new evidence). If recording fails this throws before the
    // hold is touched, so it stays in the index as-is.
    await flagForReconciliation(orderId, "cancel_outcome_unknown");
    await deferHold(orderId);
    return "continue";
  }

  const secondRead = await withProviderBudget((timeoutMs) =>
    retrievePayment(paymentId, { timeoutMs })
  );
  if (!secondRead.started) {
    // Cancellation issued, but no budget left to confirm its effect.
    await flagForReconciliation(orderId, "cancel_issued_retrieve_deferred");
    await deferHold(orderId);
    return "budget_exhausted";
  }
  const second = await reconcileKnownOrder(order, secondRead.value);
  if (second.result === "paid" || second.result === "released") return "continue";
  if (second.result === "transient") {
    // Cancellation issued but the resulting state cannot be confirmed.
    await flagForReconciliation(orderId, "cancel_issued_retrieve_inconclusive");
    await deferHold(orderId);
    return "continue";
  }
  if (second.result === "unmatched_money" || second.result === "conflict") {
    await redis.zrem(pendingHoldsKey(), orderId);
    return "continue";
  }
  if (second.result === "not_final") {
    // Stripe would not cancel it, but it isn't settled either (for example
    // still processing). It will settle, so a later pass looks again.
    await flagForReconciliation(orderId, "cancel_then_not_final");
    await deferHold(orderId);
    return "continue";
  }
  // An anomaly: retain, flag, and move to the reconciliation index.
  await retainAndDequeue(orderId, reconcileResultReason(second));
  return "continue";
}

export async function getRemainingInventory(
  eventId: string,
  tierName: string,
  totalInventory: number
): Promise<number> {
  await reapExpiredHolds();
  const result = await evalWithSeedCheck(
    READ_AVAILABILITY_SCRIPT,
    [inventoryKey(eventId, tierName), inventoryInitKey(eventId, tierName)],
    [String(totalInventory), String(MAX_INVENTORY)],
    eventId,
    tierName
  );
  const code = resultCode(result);
  if (code === "LOST") {
    throw new InventoryStateError(
      `inventory counter for ${eventId}:${tierName} is missing but the tier was initialized; ` +
        `refusing to reset availability to full`
    );
  }
  if (code !== "OK") {
    throw new InventoryStateError(
      `inventory state for ${eventId}:${tierName} could not be read (${String(result[1] ?? code)})`
    );
  }
  const remaining = Number(result[1]);
  // Clamped on both ends for DISPLAY only: never below 0, never above
  // totalInventory. This is a read-time presentation safety net, not
  // evidence that accounting is correct — the integration tests assert
  // the RAW counter, never this clamped value. It does NOT paper over a
  // missing counter: that case throws above rather than clamping.
  return Math.min(totalInventory, Math.max(0, remaining));
}

// Atomically reserve inventory AND persist the order and its hold
// together (see RESERVE_AND_CREATE_SCRIPT). Either all of it happens or
// none of it does, closing the old gap where a decrement could land with
// no recoverable order to reap. Resubmitting the SAME order id never
// decrements twice or overwrites the stored order: a matching booking
// returns "exists" (the order already exists, with whatever status it has
// now), a different booking under the same id returns "conflict", and a
// tier whose counter was lost returns "lost" — all without mutation.
// This is internal-operation replay safety, NOT client checkout
// idempotency (a fresh HTTP checkout still mints a new order id).
//
// The order must carry its guest owner (order.ownerHash), its booking
// attempt (attemptId), and its show date (eventDate).
// Without them the script refuses ("error"); a replay by a different owner
// is "conflict"; an attempt already bound to another order is
// "attempt_exists" / "attempt_conflict" (see reserveBookingAttempt for the
// bound order's id).
export async function reserveAndCreateOrder(
  order: Order,
  totalInventory: number
): Promise<ReserveResult> {
  return (await reserveBookingAttempt(order, totalInventory)).result;
}

export interface ReserveOutcome {
  result: ReserveResult;
  // For attempt_exists / attempt_conflict: the order the attempt is bound to.
  boundOrderId?: string;
}

// `forgetAfterSeconds` is for practice orders only: Redis forgets them after a
// while, the books keep them.
export async function reserveBookingAttempt(
  order: Order,
  totalInventory: number,
  forgetAfterSeconds = 0
): Promise<ReserveOutcome> {
  if (forgetAfterSeconds > 0 && !isPracticeEvent(order.eventId)) {
    throw new Error("only a practice order may be forgotten");
  }
  await reapExpiredHolds();
  const result = await evalWithSeedCheck(
    RESERVE_AND_CREATE_SCRIPT,
    [
      inventoryKey(order.eventId, order.tierName),
      orderKey(order.id),
      pendingHoldsKey(),
      inventoryInitKey(order.eventId, order.tierName),
      guestOrdersKey(order.ownerHash ?? ""),
      bookingAttemptKey(order.ownerHash ?? "", order.attemptId ?? ""),
    ],
    [
      JSON.stringify(order),
      String(totalInventory),
      String(MAX_INVENTORY),
      redisKeyPrefix(),
      String(forgetAfterSeconds),
    ],
    order.eventId,
    order.tierName
  );
  const code = resultCode(result);
  if (code === "OK") return { result: "created" };
  if (code === "SOLD_OUT") return { result: "sold_out" };
  if (code === "EXISTS") return { result: "exists" };
  if (code === "CONFLICT") return { result: "conflict" };
  if (code === "ATTEMPT_EXISTS") return { result: "attempt_exists", boundOrderId: String(result[1]) };
  if (code === "ATTEMPT_CONFLICT") {
    return { result: "attempt_conflict", boundOrderId: String(result[1]) };
  }
  if (code === "LOST") return { result: "lost" };
  return { result: "error" };
}

// The order an owner's booking attempt is bound to, if any. A plain read for
// the order route's pre-check; the reserve script re-checks atomically.
export async function peekBookingAttempt(
  ownerHash: string,
  attemptId: string
): Promise<string | null> {
  const record = await redis.get<{ orderId?: unknown }>(bookingAttemptKey(ownerHash, attemptId));
  return record && typeof record.orderId === "string" ? record.orderId : null;
}

// Guarded compare-and-set status transition with its inventory effect.
// Exposed for callers that need the precise outcome (and for tests);
// updateOrderStatus wraps it with fixed semantics.
export async function transitionOrder(
  id: string,
  from: OrderStatus,
  to: OrderStatus,
  releasesInventory: boolean,
  options: { requireNoPaymentId?: boolean } = {}
): Promise<TransitionResult> {
  // Read once to derive the inventory key (eventId/tierName never change
  // for an order). The transition's correctness does not depend on this
  // read — the script re-checks the status atomically — so a status that
  // changes between here and the eval is handled as NOOP/CONFLICT.
  const order = await readOrder(id);
  if (!order) return "not_found";

  const result = await evalScript(
    TRANSITION_SCRIPT,
    [orderKey(id), inventoryKey(order.eventId, order.tierName), pendingHoldsKey()],
    [
      id,
      from,
      to,
      releasesInventory ? "1" : "0",
      String(MAX_INVENTORY),
      options.requireNoPaymentId ? "1" : "0",
    ]
  );
  const code = resultCode(result);
  if (code === "OK") return "applied";
  if (code === "NOOP") return "noop";
  if (code === "CONFLICT") return "conflict";
  if (code === "HAS_PAYMENT") return "has_payment";
  if (code === "NOT_FOUND") return "not_found";
  return "error";
}

// Statuses whose transition from pending releases the held inventory
// back to the tier. succeeded keeps the seat.
const RELEASING_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>(["failed", "expired"]);

// Fixed-semantics pending -> terminal transition, used by the order
// route's own provider-failure path. (Provider-driven outcomes — webhook,
// payment-status read, expiry — go through the shared reconciliation in
// applyDecision, which calls transitionOrder directly.) Atomic and
// idempotent by construction: concurrent or repeated callers resolve to a
// single applied transition; the others see a non-pending status and
// no-op, never a second inventory release.
export async function updateOrderStatus(id: string, status: OrderStatus): Promise<void> {
  await transitionOrder(id, "pending", status, RELEASING_STATUSES.has(status));
}

// Attaches the provider payment id to an existing order without
// rewriting any other field. Safe to repeat (same id -> noop) and
// refuses to clobber a different id (conflict); never resurrects a
// resolved order's status or hold.
export async function attachPaymentId(id: string, paymentId: string): Promise<AttachResult> {
  const result = await evalScript(ATTACH_PAYMENT_SCRIPT, [orderKey(id)], [paymentId]);
  const code = resultCode(result);
  if (code === "OK") return "ok";
  if (code === "NOOP") return "noop";
  if (code === "CONFLICT") return "conflict";
  if (code === "NOT_FOUND") return "not_found";
  return "error";
}

export async function getOrder(id: string): Promise<Order | undefined> {
  await reapExpiredHolds();
  return readOrder(id);
}

// Reads the stored order WITHOUT getOrder's lazy-reap side effect. The
// webhook handler uses this: authenticating a delivery and binding a
// payment to its order must not incidentally trigger unrelated hold
// expiry/cancellation work (which reapExpiredHolds does, and which can
// itself call the provider). Returns the order as-is, or undefined if the
// key is absent.
export async function peekOrder(id: string): Promise<Order | undefined> {
  return readOrder(id);
}

// Several stored orders at once, without side effects.
export async function peekOrders(ids: string[]): Promise<Map<string, Order>> {
  if (ids.length === 0) return new Map();
  const orders = await redis.mget<(Order | null)[]>(...ids.map(orderKey));
  return new Map(orders.flatMap((o, i) => (o && typeof o === "object" ? [[ids[i], o] as const] : [])));
}

// A tier's seat counter as stored, or null when there is none.
export async function readSeatCounter(eventId: string, tierName: string): Promise<number | null> {
  const raw = await redis.get<unknown>(inventoryKey(eventId, tierName));
  return raw === null || raw === undefined ? null : Number(raw);
}

// Every order whose hold is still open.
export async function pendingHoldIds(): Promise<string[]> {
  return redis.zrange<string[]>(pendingHoldsKey(), 0, -1);
}

// Settles expired holds until none is left or no pass gets any further. For
// the daily check, which has time for more than one request's worth of work.
export async function settleExpiredHolds(deadline: number, maxPasses = 50): Promise<void> {
  const seen = new Map<string, number>();
  for (let pass = 0; pass < maxPasses; pass++) {
    const expired = await redis.zcount(pendingHoldsKey(), "-inf", Date.now());
    if (expired === 0 || Date.now() > deadline) return;
    // Holds that can't be settled now go to the back of the queue. Stop once
    // the whole queue had its turn without getting shorter.
    const key = String(expired);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (seen.get(key)! > Math.ceil(expired / HOLD_EXPIRY_BATCH_SIZE) + 1) return;
    resetExpiryBudgetWindow();
    await reapExpiredHolds();
  }
}

// The newest orders created by one guest, at most `limit`, as stored. Reads
// only that guest's index and those order keys: no reap, no provider call.
// Callers still check ownership on every returned order (defence in depth),
// and an index entry whose order has gone is skipped.
export async function listGuestOrders(ownerHash: string, limit: number): Promise<Order[]> {
  const ids = await redis.zrange<string[]>(guestOrdersKey(ownerHash), 0, limit - 1, { rev: true });
  if (ids.length === 0) return [];
  const orders = await redis.mget<(Order | null)[]>(...ids.map(orderKey));
  return orders.filter((o): o is Order => o !== null && typeof o === "object");
}

// ---------------------------------------------------------------------------
// Webhook-delivery dedup marker. A bounded-TTL key set ONLY after a webhook
// delivery's business outcome is durably recorded. isWebhookEventProcessed
// lets a sequential redelivery of an already-handled event skip a duplicate
// provider read; it is NOT what prevents duplicate business effects (the
// atomic transitions are — a concurrent duplicate that races past this
// check still no-ops at the transition). Keep this a plain marker: not a
// lock, not a queue.
// ---------------------------------------------------------------------------
function webhookEventKey(eventId: string) {
  return rk(`webhook_event:${eventId}`);
}

export async function isWebhookEventProcessed(eventId: string): Promise<boolean> {
  return (await redis.exists(webhookEventKey(eventId))) === 1;
}

export async function markWebhookEventProcessed(eventId: string): Promise<void> {
  await redis.set(webhookEventKey(eventId), "1", { ex: WEBHOOK_EVENT_TTL_SECONDS });
}

// ---------------------------------------------------------------------------
// Reconciliation flag + payment-attempt marker.
// ---------------------------------------------------------------------------

export interface ReconcileFlag {
  reason: string; // bounded, non-sensitive slug
  at: number; // epoch ms
}

type RecordOutcome = "FLAGGED" | "RESOLVED" | "HAS_PAYMENT";

// Writes a reconciliation flag (bounded, non-sensitive reason + timestamp)
// and its reconcile_needed index entry atomically; in 'dequeue' mode also
// removes the hold from the pending index in the same step (see
// RECORD_RECONCILE_SCRIPT). Never rewrites the order and never changes
// inventory. Throws if the record could not be written, so a caller can
// never mistake a failed record for a handled order.
async function recordReconciliation(
  orderId: string,
  reason: string,
  mode: "record" | "dequeue",
  requireNoPaymentId = false
): Promise<RecordOutcome> {
  const at = Date.now();
  const flag = JSON.stringify({ reason: reason.slice(0, 64), at });
  const result = await evalScript(
    RECORD_RECONCILE_SCRIPT,
    [orderKey(orderId), pendingHoldsKey(), reconcileKey(orderId), reconcileIndexKey()],
    [orderId, flag, String(at), mode, requireNoPaymentId ? "1" : "0"]
  );
  const code = resultCode(result);
  if (code === "FLAGGED" || code === "RESOLVED" || code === "HAS_PAYMENT") return code;
  throw new Error(`reconciliation record failed (${String(result[1] ?? code)})`);
}

// Records that an order needs later reconciliation (a failed-but-retained
// payment, an inconclusive cancellation, a late conflict). Leaves the
// pending-holds index untouched.
export async function flagForReconciliation(orderId: string, reason: string): Promise<void> {
  await recordReconciliation(orderId, reason, "record");
}

// Retains the allocation, records the flag, and moves the hold from the
// pending index to the reconciliation index — atomically, and only while
// the order is still pending (and, if requested, still has no payment id).
async function retainAndDequeue(
  orderId: string,
  reason: string,
  requireNoPaymentId = false
): Promise<RecordOutcome> {
  return recordReconciliation(orderId, reason, "dequeue", requireNoPaymentId);
}

// Keeps a hold eligible for a later lazy-expiry pass but moves it behind
// holds that expired earlier (re-scored to now), so one hold that keeps
// failing — e.g. a payment read that always times out and would otherwise
// consume the whole budget — cannot starve the rest of the queue. XX: never
// re-adds a hold that a concurrent transition has already removed.
async function deferHold(orderId: string): Promise<void> {
  await redis.zadd(pendingHoldsKey(), { xx: true }, { score: Date.now(), member: orderId });
}

export async function getReconciliationFlag(orderId: string): Promise<ReconcileFlag | null> {
  return (await redis.get<ReconcileFlag>(reconcileKey(orderId))) ?? null;
}

// ---------------------------------------------------------------------------
// Shared reconciliation: map AUTHORITATIVE provider state onto the local
// order using the same binding (payment-policy) and the same atomic
// transitions on every path (webhook, payment-status read, expiry). No HTTP
// response code, event name, or metadata alone ever drives an outcome.
// ---------------------------------------------------------------------------

export type ReconcileResult =
  | { result: "paid" }
  | { result: "released" }
  // Paid at Stripe, but not for an order that can take it. Flagged for a
  // person, never dropped.
  | { result: "unmatched_money"; reason: string }
  | { result: "not_final"; reason: string }
  | { result: "conflict"; current: OrderStatus }
  | { result: "not_ready"; reason: string }
  | { result: "mismatch"; reason: string }
  | { result: "transient"; reason: string }
  | { result: "unknown_payment" };

export function reconcileResultReason(r: ReconcileResult): string {
  if (r.result === "unknown_payment") return "provider_unknown_payment";
  if (r.result === "conflict") return `conflict_over_${r.current}`;
  if ("reason" in r && r.reason) return r.reason;
  return r.result;
}

// Applies the single transition a decision justifies, atomically, and
// records reconciliation for outcomes that collide with an already-terminal
// order (a late conflict). Uses readOrder (no reap).
async function applyDecision(
  order: Order,
  payment: ProviderPayment,
  decision: Decision,
  readRefunds?: ReadRefunds
): Promise<ReconcileResult> {
  if (decision.action === "succeed") return settlePaid(order, payment, readRefunds);
  if (decision.action === "pending") {
    // Non-terminal: no guessed terminal outcome. Caller decides whether to
    // retry (webhook / status) or attempt cancellation (expiry).
    return { result: "not_final", reason: decision.reason };
  }

  const tr = await transitionOrder(order.id, "pending", decision.to, decision.release);
  if (tr === "applied" || tr === "noop") return { result: "released" };
  if (tr === "conflict") {
    // Late / conflicting evidence: the order is already in a different
    // terminal state. Do NOT overwrite it; record the conflict.
    const current = (await readOrder(order.id))?.status ?? order.status;
    await flagForReconciliation(order.id, `conflict_${decision.to}_over_${current}`);
    return { result: "conflict", current };
  }
  // not_found / error — the order vanished or a data error; retryable.
  return { result: "transient", reason: `transition_${tr}` };
}

// Money first, ticket second: the payment and its refunds go into the books,
// and only then does the order become paid. If anything here fails, the order
// stays as it is and the next message, status check or expiry pass repeats it.
type ReadRefunds = (paymentId: string) => Promise<ProviderRefund[] | null>;

async function settlePaid(
  order: Order,
  payment: ProviderPayment,
  readRefunds?: ReadRefunds
): Promise<ReconcileResult> {
  const booked = await bookPaidPayment(payment, readRefunds);
  if (booked.kind === "not_ready") return { result: "transient", reason: booked.reason };
  if (booked.kind === "refused") return notBookable(order.id);
  if (booked.kind === "unmatched") {
    await flagMoney(order.id, "not_this_orders_payment");
    return { result: "unmatched_money", reason: "not_this_orders_payment" };
  }
  const applied = await applyPaidOrder(order, booked.returnedTickets);
  if (applied === "applied" || applied === "noop") {
    // Somebody refunded part of it outside the app. Which ticket that was for,
    // only a person can say.
    if (booked.outsideRefund && booked.returnedTickets < order.quantity) {
      await flagForReconciliation(order.id, "refund_outside_app");
    }
    return { result: "paid" };
  }
  if (applied === "conflict") {
    const current = (await readOrder(order.id))?.status ?? order.status;
    await flagForReconciliation(order.id, `conflict_succeeded_over_${current}`);
    return { result: "conflict", current };
  }
  return { result: "transient", reason: `apply_paid_${applied}` };
}

// See APPLY_PAID_SCRIPT.
export async function applyPaidOrder(order: Order, returnedTickets: number): Promise<TransitionResult> {
  const result = await evalScript(
    APPLY_PAID_SCRIPT,
    [orderKey(order.id), inventoryKey(order.eventId, order.tierName), pendingHoldsKey()],
    [order.id, String(returnedTickets), String(MAX_INVENTORY)]
  );
  const code = resultCode(result);
  if (code === "OK") return "applied";
  if (code === "NOOP") return "noop";
  if (code === "CONFLICT") return "conflict";
  if (code === "NOT_FOUND") return "not_found";
  return "error";
}

// Reconcile a KNOWN, already-retrieved provider payment against its order.
// Used by the webhook and the payment-status read (both already hold `pp`).
export async function reconcileRetrievedPayment(
  pp: ProviderPayment,
  requestedPaymentId: string
): Promise<ReconcileResult> {
  const orderId = pp.orderId;
  if (!orderId) return { result: "mismatch", reason: "no_order_association" };
  if (!UUID_RE.test(orderId)) return { result: "mismatch", reason: "malformed_order_id" };
  const order = await readOrder(orderId); // no reap
  if (!order) return notThisOrder(pp, "unknown_order");
  const bound = bindPaymentToOrder(order, pp, requestedPaymentId);
  if (bound.kind === "reject") return notThisOrder(pp, bound.reason);
  if (bound.kind === "retry") {
    // Not copied to Redis yet, unless Postgres closed the order for good.
    const row = await readPaymentOrder(orderId);
    if (row?.closed) return notThisOrder(pp, `order_${row.closed}`);
    return { result: "not_ready", reason: bound.reason };
  }
  return applyDecision(order, pp, decideFromStatus(pp.status));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A payment that names one of our orders but can't be applied to it. Unpaid,
// it means nothing. Paid, it is somebody's money: flag it for a person and book
// it. If booking isn't possible yet, the caller must come back.
async function notThisOrder(
  pp: ProviderPayment,
  reason: string,
  readRefunds?: ReadRefunds
): Promise<ReconcileResult> {
  if (pp.status !== "succeeded" || !pp.orderId || !UUID_RE.test(pp.orderId)) {
    return { result: "mismatch", reason };
  }
  await flagMoney(pp.orderId, reason);
  if (pp.livemode) return { result: "unmatched_money", reason };
  const booked = await bookPaidPayment(pp, readRefunds);
  if (booked.kind === "refused") return notBookable(pp.orderId);
  return booked.kind === "not_ready"
    ? { result: "transient", reason: booked.reason }
    : { result: "unmatched_money", reason };
}

// Paid, but the books refuse it. The seats stay held and a person is told.
async function notBookable(orderId: string): Promise<ReconcileResult> {
  await flagForReconciliation(orderId, "money_not_bookable");
  logEvent("error", "payment.not_bookable", { orderId });
  return { result: "transient", reason: "not_bookable" };
}

async function flagMoney(orderId: string, reason: string): Promise<void> {
  await flagForReconciliation(orderId, `money_without_order_${reason}`);
  logEvent("error", "payment.unmatched_money", { orderId, reason });
}

// Retrieve + reconcile by payment id. Used by the webhook (which has only a
// payment id and does not need the payment object afterwards).
export async function reconcilePaymentById(paymentId: string): Promise<ReconcileResult> {
  const retrieved = await retrievePayment(paymentId);
  if (!retrieved.ok) {
    return retrieved.category === "not_found"
      ? { result: "unknown_payment" }
      : { result: "transient", reason: "provider_unavailable" };
  }
  return reconcileRetrievedPayment(retrieved.payment, paymentId);
}

// Reconcile a KNOWN order (expiry path) against a retrieval of its attached
// payment id: bind and apply. The retrieval is done by the caller so expiry
// can charge it to its provider-time budget.
async function reconcileKnownOrder(
  order: Order,
  retrieved: RetrievePaymentResult
): Promise<ReconcileResult> {
  const paymentId = order.paymentId;
  if (!paymentId) return { result: "not_ready", reason: "no_payment_id" };
  if (!retrieved.ok) {
    return retrieved.category === "not_found"
      ? { result: "unknown_payment" }
      : { result: "transient", reason: "provider_unavailable" };
  }
  const bound = bindPaymentToOrder(order, retrieved.payment, paymentId);
  if (bound.kind === "reject") return notThisOrder(retrieved.payment, bound.reason, refundsWithinBudget);
  if (bound.kind === "retry") return { result: "not_ready", reason: bound.reason };
  return applyDecision(
    order,
    retrieved.payment,
    decideFromStatus(retrieved.payment.status),
    refundsWithinBudget
  );
}

// Lightweight "how much interest is this event getting right now"
// counter, purely for the event page's demand signal — not tied to
// inventory or order status. Counts reservation attempts (not just
// completed payments), since the point is "people are actively trying
// to buy this," the same thing a real ticketing site's "N people
// looking at this" or "N sold in the last hour" badge is signaling.
//
// This is an approximate rolling window, not a true sliding one: the
// counter resets to 0 (via EXPIRE) roughly DEMAND_WINDOW_SECONDS after
// the *first* reservation in the current window, not exactly N seconds
// before "now" for every read. Good enough for a demand badge; not
// something to build billing or analytics on.
export async function recordDemandSignal(eventId: string): Promise<void> {
  const key = demandKey(eventId);
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, DEMAND_WINDOW_SECONDS);
  }
}

export async function getRecentDemand(eventId: string): Promise<number> {
  const count = await redis.get<number>(demandKey(eventId));
  return count ?? 0;
}
