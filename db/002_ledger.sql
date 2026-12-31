-- The books. Double entry in whole cents: the lines of an entry add up to
-- zero. Entries are only ever added.
--
-- One entry per Stripe balance movement (txn_...), so a repeated or late
-- message can't count money twice. The amounts are Stripe's own.
--
-- The database refuses on its own: an entry with fewer than two lines or a sum
-- other than zero, a line added to an older entry, and any change, delete or
-- truncate. The app's login can read and call the functions, nothing else.

create table conticx.account (
  code        text primary key,
  description text not null
);

insert into conticx.account (code, description) values
  ('stripe_balance', 'What Stripe holds for us'),
  ('stripe_fees',    'What Stripe charged us'),
  ('sales',          'Tickets sold, our service fee included'),
  ('refunds',        'Given back to buyers for returned tickets'),
  ('owed_to_buyers', 'Money received that no order can take');

create table conticx.entry (
  id                bigint generated always as identity primary key,
  kind              text not null check (kind in
                      ('sale', 'unmatched_payment', 'refund', 'refund_failed', 'correction')),
  stripe_txn_id     text not null check (stripe_txn_id ~ '^txn_[A-Za-z0-9_]+$'),
  -- Stripe's own time of the movement. Comparisons with Stripe use this one.
  stripe_created_at timestamptz not null,
  order_id          uuid not null,
  stripe_payment_id text not null,
  stripe_refund_id  text,
  corrects          bigint unique references conticx.entry (id),
  note              text,
  created_at        timestamptz not null default now(),
  written_in        xid8 not null default pg_current_xact_id(),
  constraint correction_points_back check ((kind = 'correction') = (corrects is not null)),
  constraint refund_has_id check (kind not in ('refund', 'refund_failed') or stripe_refund_id is not null)
);

-- One Stripe movement, one entry. Corrections repeat the number they correct.
create unique index entry_once_per_movement on conticx.entry (stripe_txn_id) where corrects is null;
-- A payment is booked once, whatever Stripe calls the movement.
create unique index entry_once_per_payment on conticx.entry (stripe_payment_id)
  where kind in ('sale', 'unmatched_payment');
create index entry_by_order on conticx.entry (order_id);

create table conticx.line (
  entry_id     bigint not null references conticx.entry (id),
  account      text not null references conticx.account (code),
  amount_cents bigint not null check (amount_cents <> 0),
  primary key (entry_id, account)
);

create function conticx.refuse_change() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'the books are only ever added to (% on %)', tg_op, tg_table_name
    using errcode = 'restrict_violation';
end
$$;

create trigger entry_no_change before update or delete on conticx.entry
  for each row execute function conticx.refuse_change();
create trigger entry_no_truncate before truncate on conticx.entry
  for each statement execute function conticx.refuse_change();
create trigger line_no_change before update or delete on conticx.line
  for each row execute function conticx.refuse_change();
create trigger line_no_truncate before truncate on conticx.line
  for each statement execute function conticx.refuse_change();

create function conticx.line_joins_new_entry() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if (select written_in from conticx.entry where id = new.entry_id) is distinct from pg_current_xact_id() then
    raise exception 'entry % is closed, no line can be added', new.entry_id using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

create trigger line_only_with_its_entry before insert on conticx.line
  for each row execute function conticx.line_joins_new_entry();

create function conticx.entry_adds_up() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_entry bigint;
  v_lines integer;
  v_sum numeric;
begin
  if tg_table_name = 'entry' then v_entry := new.id; else v_entry := new.entry_id; end if;
  select count(*), coalesce(sum(amount_cents), 0) into v_lines, v_sum
    from conticx.line where entry_id = v_entry;
  if v_lines < 2 or v_sum <> 0 then
    raise exception 'entry % does not add up: % lines, sum %', v_entry, v_lines, v_sum
      using errcode = 'check_violation';
  end if;
  return null;
end
$$;

create constraint trigger entry_adds_up after insert on conticx.entry
  deferrable initially deferred for each row execute function conticx.entry_adds_up();
create constraint trigger line_adds_up after insert on conticx.line
  deferrable initially deferred for each row execute function conticx.entry_adds_up();

-- Tickets and refund money per order. refund_* counts requests that are not
-- refused. returned_tickets only ever goes up: seats follow it.
alter table conticx.payment_order
  add column refund_tickets   integer not null default 0,
  add column refund_cents     bigint  not null default 0,
  add column returned_tickets integer not null default 0,
  add constraint refund_within_order check (
    refund_tickets between 0 and quantity
    and refund_cents between 0 and amount_cents
    and returned_tickets between 0 and quantity
  );

create table conticx.refund_request (
  id               uuid primary key,
  order_id         uuid not null references conticx.payment_order (order_id),
  tickets          integer not null check (tickets > 0),
  amount_cents     bigint not null check (amount_cents > 0),
  status           text not null default 'open' check (status in ('open', 'done', 'refused', 'failed_later')),
  reason           text,
  stripe_refund_id text unique,
  created_at       timestamptz not null default now(),
  settled_at       timestamptz
);
create index refund_request_by_order on conticx.refund_request (order_id);
create index refund_request_open on conticx.refund_request (created_at) where status = 'open';

create function conticx.returned_only_goes_up() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.returned_tickets < old.returned_tickets then
    raise exception 'returned tickets never come back (order %)', old.order_id using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;
create trigger returned_only_goes_up before update on conticx.payment_order
  for each row execute function conticx.returned_only_goes_up();

-- Writes one entry with its lines, or finds the same one already written. The
-- same movement with other numbers is an error, never a silent skip. A
-- corrected entry counts with its corrections.
-- Internal: not granted to the app.
create function conticx.write_entry(
  p_kind text, p_txn text, p_created timestamptz, p_order uuid, p_payment text, p_refund text,
  p_counter_account text, p_amount bigint, p_fee bigint, p_net bigint, p_currency text
) returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
  v_same boolean;
begin
  if upper(p_currency) is distinct from 'USD' then
    raise exception 'movement % is not in dollars', p_txn using errcode = 'check_violation';
  end if;
  if p_net is distinct from p_amount - p_fee or p_amount = 0 then
    raise exception 'movement % does not add up at the source', p_txn using errcode = 'check_violation';
  end if;

  insert into conticx.entry (kind, stripe_txn_id, stripe_created_at, order_id, stripe_payment_id, stripe_refund_id)
  values (p_kind, p_txn, p_created, p_order, p_payment, p_refund)
  on conflict (stripe_txn_id) where corrects is null do nothing
  returning id into v_id;

  if v_id is not null then
    insert into conticx.line (entry_id, account, amount_cents)
    select v_id, account, cents
      from (values ('stripe_balance', p_net), ('stripe_fees', p_fee), (p_counter_account, -p_amount)) as l (account, cents)
     where cents <> 0;
    return true;
  end if;

  select e.kind = p_kind and e.order_id = p_order and e.stripe_payment_id = p_payment
         and e.stripe_refund_id is not distinct from p_refund
         and b.net = p_net and b.fee = p_fee and b.counter = -p_amount
    into strict v_same
    from conticx.entry e
    cross join lateral (
      select coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_balance'), 0) as net,
             coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_fees'), 0) as fee,
             coalesce(sum(l.amount_cents) filter (where l.account = p_counter_account), 0) as counter
        from conticx.entry x join conticx.line l on l.entry_id = x.id
       where x.stripe_txn_id = p_txn
    ) b
   where e.stripe_txn_id = p_txn and e.corrects is null;
  if not v_same then
    raise exception 'movement % is already booked with other details', p_txn using errcode = 'unique_violation';
  end if;
  return false;
end
$$;

-- Books a payment. A 'sale' only if it is the payment saved for an order that
-- can take it, for the right amount. Anything else is money we owe back.
create function conticx.book_payment(
  p_order uuid, p_payment text, p_txn text, p_created timestamptz,
  p_amount bigint, p_fee bigint, p_net bigint, p_currency text
) returns table (kind text, returned_tickets integer)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  o conticx.payment_order;
  v_kind text := 'unmatched_payment';
begin
  select * into o from conticx.payment_order where order_id = p_order for update;
  if found and o.stripe_payment_id = p_payment and o.amount_cents = p_amount then
    v_kind := 'sale';
  end if;
  perform conticx.write_entry(v_kind, p_txn, p_created, p_order, p_payment, null,
    case v_kind when 'sale' then 'sales' else 'owed_to_buyers' end, p_amount, p_fee, p_net, p_currency);
  return query select v_kind, coalesce(o.returned_tickets, 0);
end
$$;

-- What an order can still give back. Money that already left counts even if we
-- did not start it (a refund in Stripe's dashboard), and so do open requests.
create function conticx.refund_left(p_order uuid) returns table (cents bigint, tickets integer)
language sql stable rows 1 set search_path = pg_catalog, pg_temp as $$
  select greatest(0, least(
           o.amount_cents - o.refund_cents,
           o.amount_cents
             - (select coalesce(sum(l.amount_cents), 0)::bigint from conticx.entry e
                  join conticx.line l on l.entry_id = e.id
                 where e.order_id = o.order_id and l.account = 'refunds')
             - (select coalesce(sum(r.amount_cents), 0)::bigint from conticx.refund_request r
                 where r.order_id = o.order_id and r.status = 'open'))),
         o.quantity - greatest(o.refund_tickets, o.returned_tickets)
    from conticx.payment_order o where o.order_id = p_order
$$;

-- Asks for a refund of some tickets. Returns 'ok', 'same' (this request was
-- made before), 'conflict' (same id, other details), 'not_paid', 'too_many',
-- 'amount_changed' (not the amount the buyer confirmed) or 'not_found' (no such
-- order for this visitor).
create function conticx.request_refund(
  p_id uuid, p_order uuid, p_owner_hash text, p_tickets integer, p_confirmed_cents bigint
)
returns table (result text, amount_cents bigint, status text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  o conticx.payment_order;
  r conticx.refund_request;
  v_left_tickets integer;
  v_left_cents bigint;
  v_amount bigint;
begin
  select * into o from conticx.payment_order where order_id = p_order for update;
  if not found or o.owner_hash <> p_owner_hash then
    return query select 'not_found'::text, 0::bigint, null::text; return;
  end if;
  select * into r from conticx.refund_request where id = p_id;
  if found then
    if r.order_id = p_order and r.tickets = p_tickets then
      return query select 'same'::text, r.amount_cents, r.status;
    else
      return query select 'conflict'::text, 0::bigint, null::text;
    end if;
    return;
  end if;
  if not exists (select 1 from conticx.entry where order_id = p_order and kind = 'sale') then
    return query select 'not_paid'::text, 0::bigint, null::text; return;
  end if;

  select cents, tickets into v_left_cents, v_left_tickets from conticx.refund_left(p_order);
  if p_tickets is null or p_tickets < 1 or p_tickets > v_left_tickets or v_left_cents <= 0 then
    return query select 'too_many'::text, 0::bigint, null::text; return;
  end if;
  v_amount := conticx.refund_amount(v_left_cents, v_left_tickets, p_tickets);
  if v_amount <= 0 then
    return query select 'too_many'::text, 0::bigint, null::text; return;
  end if;
  if p_confirmed_cents is not null and p_confirmed_cents <> v_amount then
    return query select 'amount_changed'::text, v_amount, null::text; return;
  end if;

  update conticx.payment_order
     set refund_tickets = refund_tickets + p_tickets, refund_cents = refund_cents + v_amount
   where order_id = p_order;
  insert into conticx.refund_request (id, order_id, tickets, amount_cents)
  values (p_id, p_order, p_tickets, v_amount);
  return query select 'ok'::text, v_amount, 'open'::text;
end
$$;

-- What a buyer gets back: the same share of what is left, rounded down; the
-- last tickets get everything that is left.
create function conticx.refund_amount(p_left_cents bigint, p_left_tickets integer, p_tickets integer) returns bigint
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p_tickets >= p_left_tickets then p_left_cents
              else p_left_cents * p_tickets / p_left_tickets end
$$;

-- Remembers Stripe's id for a refund whose money has not moved yet.
create function conticx.note_refund_id(p_id uuid, p_refund text) returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  update conticx.refund_request set stripe_refund_id = p_refund
   where id = p_id and stripe_refund_id is null
$$;

-- Ends an open request that Stripe refused, and frees its tickets and money.
-- Once: only an open request can be refused.
create function conticx.refuse_refund(p_id uuid, p_reason text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_order uuid;
  r conticx.refund_request;
begin
  select order_id into v_order from conticx.refund_request where id = p_id;
  if not found then return false; end if;
  perform 1 from conticx.payment_order where order_id = v_order for update;
  update conticx.refund_request set status = 'refused', reason = left(p_reason, 64), settled_at = now()
   where id = p_id and status = 'open' returning * into r;
  if not found then return false; end if;
  update conticx.payment_order
     set refund_tickets = refund_tickets - r.tickets, refund_cents = refund_cents - r.amount_cents
   where order_id = v_order;
  return true;
end
$$;

-- Books money that left for a refund. Our own request becomes 'done' and its
-- tickets count as returned. A refund we did not start returns all tickets
-- once the whole price went back; a part goes to a person. p_failed: Stripe
-- already shows it as failed, so it returns no tickets.
create function conticx.book_refund(
  p_order uuid, p_payment text, p_refund text, p_request uuid, p_txn text, p_created timestamptz,
  p_amount bigint, p_fee bigint, p_net bigint, p_currency text, p_failed boolean
) returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o conticx.payment_order;
  r conticx.refund_request;
  v_paid_as text;
  v_given_back bigint;
begin
  select * into o from conticx.payment_order where order_id = p_order for update;
  select kind into v_paid_as from conticx.entry
   where stripe_payment_id = p_payment and order_id = p_order and kind in ('sale', 'unmatched_payment');
  if not found then
    raise exception 'refund % comes before its payment is booked', p_refund using errcode = 'restrict_violation';
  end if;
  if p_amount >= 0 then
    raise exception 'refund % does not take money out', p_refund using errcode = 'check_violation';
  end if;
  perform conticx.write_entry('refund', p_txn, p_created, p_order, p_payment, p_refund,
    case v_paid_as when 'sale' then 'refunds' else 'owed_to_buyers' end, p_amount, p_fee, p_net, p_currency);
  if v_paid_as <> 'sale' then return 0; end if;

  update conticx.refund_request
     set status = 'done', stripe_refund_id = p_refund, settled_at = now()
   where id = p_request and order_id = p_order and status = 'open' and amount_cents = -p_amount
     and (stripe_refund_id is null or stripe_refund_id = p_refund)
  returning * into r;
  if found then
    update conticx.payment_order set returned_tickets = least(quantity, returned_tickets + r.tickets)
     where order_id = p_order;
  end if;

  select coalesce(sum(l.amount_cents), 0) into v_given_back
    from conticx.entry e join conticx.line l on l.entry_id = e.id
   where e.order_id = p_order and l.account = 'refunds';
  if v_given_back >= o.amount_cents and not p_failed then
    update conticx.payment_order set returned_tickets = quantity where order_id = p_order and returned_tickets < quantity;
  end if;

  select returned_tickets into o.returned_tickets from conticx.payment_order where order_id = p_order;
  return o.returned_tickets;
end
$$;

-- Books money that came back because a refund failed. The tickets stay
-- returned: their seats may already belong to someone else.
create function conticx.book_refund_failure(
  p_order uuid, p_payment text, p_refund text, p_txn text, p_created timestamptz,
  p_amount bigint, p_fee bigint, p_net bigint, p_currency text
) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_paid_as text;
begin
  perform 1 from conticx.payment_order where order_id = p_order for update;
  select kind into v_paid_as from conticx.entry
   where stripe_payment_id = p_payment and order_id = p_order and kind in ('sale', 'unmatched_payment');
  if not found or p_amount <= 0 then
    raise exception 'refund failure % has no booked payment or no money', p_refund using errcode = 'restrict_violation';
  end if;
  perform conticx.write_entry('refund_failed', p_txn, p_created, p_order, p_payment, p_refund,
    case v_paid_as when 'sale' then 'refunds' else 'owed_to_buyers' end, p_amount, p_fee, p_net, p_currency);
  update conticx.refund_request set status = 'failed_later', settled_at = now()
   where stripe_refund_id = p_refund and status = 'done';
end
$$;

-- For the database owner only, by hand: one entry with the difference between
-- a wrong entry and the right numbers. Each entry can be corrected once.
create function conticx.correct_entry(p_wrong bigint, p_difference jsonb, p_note text) returns bigint
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
begin
  insert into conticx.entry
    (kind, stripe_txn_id, stripe_created_at, order_id, stripe_payment_id, stripe_refund_id, corrects, note)
  select 'correction', stripe_txn_id, stripe_created_at, order_id, stripe_payment_id, stripe_refund_id, id, p_note
    from conticx.entry where id = p_wrong
  returning id into strict v_id;
  insert into conticx.line (entry_id, account, amount_cents)
  select v_id, key, value::bigint from jsonb_each_text(p_difference);
  return v_id;
end
$$;

-- Money and tickets of every order in one row, worked out from the entries.
-- Orders we only know from money that arrived for them are in it too.
create view conticx.order_statement as
select ids.order_id, o.event_id, o.tier_name, o.quantity, o.amount_cents, o.hold_expires_at,
       o.stripe_payment_id, o.close_reason,
       m.sold, m.paid_cents, m.refunded_cents, m.fee_cents, m.balance_cents, m.owed_cents, m.entries,
       case when m.sold then o.quantity - o.returned_tickets else 0 end as valid_tickets,
       coalesce(o.returned_tickets, 0) as returned_tickets,
       coalesce(o.refund_tickets, 0) as refund_tickets,
       coalesce(o.refund_cents, 0) as refund_cents,
       o.owner_hash, q.own_returned, q.open_tickets, q.open_requests, q.oldest_open, q.done_cents, q.failed_cents, m.failed_later
  from (select order_id from conticx.payment_order union select order_id from conticx.entry) ids
  left join conticx.payment_order o on o.order_id = ids.order_id
  cross join lateral (
    select coalesce(bool_or(e.kind = 'sale'), false) as sold,
           coalesce(-sum(l.amount_cents) filter (where l.account = 'sales'), 0)::bigint as paid_cents,
           coalesce(sum(l.amount_cents) filter (where l.account = 'refunds'), 0)::bigint as refunded_cents,
           coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_fees'), 0)::bigint as fee_cents,
           coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_balance'), 0)::bigint as balance_cents,
           coalesce(-sum(l.amount_cents) filter (where l.account = 'owed_to_buyers'), 0)::bigint as owed_cents,
           (count(distinct e.id) filter (where e.kind = 'refund_failed'))::integer as failed_later,
           count(distinct e.id)::integer as entries
      from conticx.entry e join conticx.line l on l.entry_id = e.id
     where e.order_id = ids.order_id
  ) m
  cross join lateral (
    select coalesce(sum(tickets) filter (where status = 'open'), 0)::integer as open_tickets,
           (count(*) filter (where status = 'open'))::integer as open_requests,
           min(created_at) filter (where status = 'open') as oldest_open,
           coalesce(sum(amount_cents) filter (where status = 'done'), 0)::bigint as done_cents,
           coalesce(sum(amount_cents) filter (where status = 'failed_later'), 0)::bigint as failed_cents,
           coalesce(sum(tickets) filter (where status in ('done', 'failed_later')), 0)::integer as own_returned
      from conticx.refund_request where order_id = ids.order_id
  ) q;

revoke all on all functions in schema conticx from public;
grant select on conticx.account, conticx.entry, conticx.line, conticx.refund_request, conticx.order_statement
  to conticx_app;
grant execute on function
  conticx.book_payment(uuid, text, text, timestamptz, bigint, bigint, bigint, text),
  conticx.request_refund(uuid, uuid, text, integer, bigint),
  conticx.refund_amount(bigint, integer, integer),
  conticx.refund_left(uuid),
  conticx.note_refund_id(uuid, text),
  conticx.refuse_refund(uuid, text),
  conticx.book_refund(uuid, text, text, uuid, text, timestamptz, bigint, bigint, bigint, text, boolean),
  conticx.book_refund_failure(uuid, text, text, text, timestamptz, bigint, bigint, bigint, text)
  to conticx_app;
