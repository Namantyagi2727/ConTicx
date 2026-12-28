-- Reports of the daily check. Only ever added, like the books themselves: a
-- difference that went away is still in the report that saw it.

create table conticx.check_run (
  id                bigint generated always as identity primary key,
  started_at        timestamptz not null,
  finished_at       timestamptz not null default now(),
  status            text not null check (status in ('clean', 'differences', 'unfinished')),
  -- What was compared, by Stripe's clock. No start: from the very beginning.
  compared_from     timestamptz,
  compared_to       timestamptz not null,
  movements         integer not null check (movements >= 0),
  orders            integer not null check (orders >= 0),
  stripe_cents      bigint not null, -- all movements at Stripe
  booked_cents      bigint not null, -- the same time in our books
  not_booked_cents  bigint not null, -- kinds we don't book, such as payouts
  finished_entries  integer not null check (finished_entries >= 0), -- written by the finishing work before
  reason            text,
  constraint unfinished_has_reason check ((status = 'unfinished') = (reason is not null))
);

create table conticx.check_finding (
  id            bigint generated always as identity primary key,
  run_id        bigint not null references conticx.check_run (id),
  kind          text not null,
  is_difference boolean not null, -- false: shown, but not a fault
  stripe_txn_id text,
  stripe_time   timestamptz,
  order_id      uuid,
  detail        jsonb not null default '{}'::jsonb
);
create index check_finding_by_run on conticx.check_finding (run_id);

create trigger check_run_no_change before update or delete on conticx.check_run
  for each row execute function conticx.refuse_change();
create trigger check_run_no_truncate before truncate on conticx.check_run
  for each statement execute function conticx.refuse_change();
create trigger check_finding_no_change before update or delete on conticx.check_finding
  for each row execute function conticx.refuse_change();
create trigger check_finding_no_truncate before truncate on conticx.check_finding
  for each statement execute function conticx.refuse_change();

-- Saves one report whole. "clean" with a difference in it is refused.
create function conticx.save_check(p_run jsonb, p_findings jsonb) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
  v_differences integer;
begin
  insert into conticx.check_run
    (started_at, status, compared_from, compared_to, movements, orders, stripe_cents, booked_cents,
     not_booked_cents, finished_entries, reason)
  select r.started_at, r.status, r.compared_from, r.compared_to, r.movements, r.orders, r.stripe_cents,
         r.booked_cents, r.not_booked_cents, r.finished_entries, r.reason
    from jsonb_to_record(p_run) as r (
      started_at timestamptz, status text, compared_from timestamptz, compared_to timestamptz,
      movements integer, orders integer, stripe_cents bigint, booked_cents bigint, not_booked_cents bigint,
      finished_entries integer, reason text)
  returning id into v_id;

  insert into conticx.check_finding (run_id, kind, is_difference, stripe_txn_id, stripe_time, order_id, detail)
  select v_id, f.kind, f.is_difference, f.stripe_txn_id, f.stripe_time, f.order_id, coalesce(f.detail, '{}'::jsonb)
    from jsonb_to_recordset(p_findings) as f (
      kind text, is_difference boolean, stripe_txn_id text, stripe_time timestamptz, order_id uuid, detail jsonb);

  select count(*) into v_differences from conticx.check_finding where run_id = v_id and is_difference;
  if (p_run ->> 'status' = 'clean' and v_differences > 0)
     or (p_run ->> 'status' = 'differences' and v_differences = 0) then
    raise exception 'the report says % but has % differences', p_run ->> 'status', v_differences
      using errcode = 'check_violation';
  end if;
  return v_id;
end
$$;

revoke all on function conticx.save_check(jsonb, jsonb) from public;
grant select on conticx.check_run, conticx.check_finding to conticx_app;
grant execute on function conticx.save_check(jsonb, jsonb) to conticx_app;
