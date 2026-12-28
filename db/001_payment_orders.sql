-- One row per booking: which Stripe payment belongs to it, and for how much.
--
-- The row decides one question for good: was a payment id saved, or was the
-- order closed first? Both writes are conditional on the other not having
-- happened, so a seat can be freed knowing that nobody can still pay for it.
-- The browser gets a payment secret only after save_payment_id said yes.
--
-- The app logs in as a member of conticx_app. That role owns nothing: it can
-- read and call the functions below, nothing else. Row locks only, always
-- inside one transaction, so this also works behind a connection pooler.

create schema conticx;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'conticx_app') then
    create role conticx_app nologin;
  end if;
end
$$;

create table conticx.payment_order (
  order_id          uuid primary key,
  owner_hash        text not null check (owner_hash ~ '^[0-9a-f]{64}$'),
  event_id          text not null,
  tier_name         text not null,
  quantity          integer not null check (quantity > 0),
  amount_cents      bigint not null check (amount_cents > 0),
  currency          text not null check (currency = 'USD'),
  hold_expires_at   timestamptz not null,
  create_try        integer not null default 1 check (create_try between 1 and 3),
  stripe_payment_id text unique check (stripe_payment_id ~ '^pi_[A-Za-z0-9_]+$'),
  closed_at         timestamptz,
  close_reason      text check (close_reason in ('hold_expired', 'given_up')),
  created_at        timestamptz not null default now(),
  -- The database itself refuses an order that is both closed and payable.
  constraint closed_or_payable check (closed_at is null or stripe_payment_id is null),
  constraint closed_has_reason check ((closed_at is null) = (close_reason is null))
);

create index payment_order_by_tier on conticx.payment_order (event_id, tier_name);

-- This database belongs to one Redis namespace and one Stripe account.
create table conticx.installation (
  only_row          boolean primary key default true check (only_row),
  id                uuid not null default gen_random_uuid(),
  redis_namespace   text not null,
  stripe_account_id text not null,
  created_at        timestamptz not null default now()
);

-- Returns 'open', 'closed', or 'conflict' (same order id, other details).
create function conticx.open_payment_order(
  p_order_id uuid, p_owner_hash text, p_event_id text, p_tier_name text,
  p_quantity integer, p_amount_cents bigint, p_currency text, p_hold_expires_at timestamptz
) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r conticx.payment_order;
begin
  insert into conticx.payment_order
    (order_id, owner_hash, event_id, tier_name, quantity, amount_cents, currency, hold_expires_at)
  values
    (p_order_id, p_owner_hash, p_event_id, p_tier_name, p_quantity, p_amount_cents, p_currency, p_hold_expires_at)
  on conflict (order_id) do nothing;

  select * into strict r from conticx.payment_order where order_id = p_order_id;
  if r.owner_hash <> p_owner_hash or r.event_id <> p_event_id or r.tier_name <> p_tier_name
     or r.quantity <> p_quantity or r.amount_cents <> p_amount_cents or r.currency <> p_currency then
    return 'conflict';
  end if;
  return case when r.closed_at is null then 'open' else 'closed' end;
end
$$;

-- Returns 'saved', 'same', 'closed', 'conflict' (another payment is saved, or
-- this payment belongs to another order), or 'not_found'.
create function conticx.save_payment_id(p_order_id uuid, p_payment_id text) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r conticx.payment_order;
begin
  begin
    update conticx.payment_order
       set stripe_payment_id = p_payment_id
     where order_id = p_order_id and stripe_payment_id is null and closed_at is null;
  exception when unique_violation then
    return 'conflict';
  end;
  if found then return 'saved'; end if;

  select * into r from conticx.payment_order where order_id = p_order_id;
  if not found then return 'not_found'; end if;
  if r.stripe_payment_id = p_payment_id then return 'same'; end if;
  if r.closed_at is not null then return 'closed'; end if;
  return 'conflict';
end
$$;

-- Closes an order that has no saved payment. Creates the row if the booking
-- stopped before it was written, so a late request finds it closed.
-- Returns 'closed' or 'has_payment'.
create function conticx.close_payment_order(
  p_order_id uuid, p_owner_hash text, p_event_id text, p_tier_name text,
  p_quantity integer, p_amount_cents bigint, p_currency text, p_hold_expires_at timestamptz,
  p_reason text
) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  has_payment boolean;
begin
  insert into conticx.payment_order as o
    (order_id, owner_hash, event_id, tier_name, quantity, amount_cents, currency, hold_expires_at,
     closed_at, close_reason)
  values
    (p_order_id, p_owner_hash, p_event_id, p_tier_name, p_quantity, p_amount_cents, p_currency,
     p_hold_expires_at, now(), p_reason)
  on conflict (order_id) do update
     set closed_at = now(), close_reason = excluded.close_reason
   where o.stripe_payment_id is null and o.closed_at is null;

  select stripe_payment_id is not null into strict has_payment
    from conticx.payment_order where order_id = p_order_id;
  return case when has_payment then 'has_payment' else 'closed' end;
end
$$;

-- Moves an order to its next creation try after Stripe answered with a saved
-- error. Only the caller that saw try p_from moves it. After the third try the
-- order is given up, which closes it.
create function conticx.next_payment_try(p_order_id uuid, p_from integer) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_from < 3 then
    update conticx.payment_order set create_try = p_from + 1
     where order_id = p_order_id and create_try = p_from
       and stripe_payment_id is null and closed_at is null;
  else
    update conticx.payment_order set closed_at = now(), close_reason = 'given_up'
     where order_id = p_order_id and create_try = 3
       and stripe_payment_id is null and closed_at is null;
  end if;
end
$$;

-- Claims this database for a Redis namespace and Stripe account the first
-- time. Returns the installation's id, or null if the caller doesn't match.
create function conticx.claim_installation(p_redis_namespace text, p_stripe_account_id text) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  result uuid;
begin
  insert into conticx.installation (redis_namespace, stripe_account_id)
  values (p_redis_namespace, p_stripe_account_id)
  on conflict (only_row) do nothing;
  select id into result from conticx.installation
   where redis_namespace = p_redis_namespace and stripe_account_id = p_stripe_account_id;
  return result;
end
$$;

revoke all on all functions in schema conticx from public;
grant usage on schema conticx to conticx_app;
grant select on conticx.payment_order, conticx.installation to conticx_app;
grant execute on all functions in schema conticx to conticx_app;
