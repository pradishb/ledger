-- A history of the Superwallet card's balance against its transactions, so a bank hold
-- (money the card bank keeps back without listing it) can be traced over time.
-- The Superwallet sync adds a row whenever the balance, the hold or the pending payments change.

create table public.superwallet_snapshots (
  id              bigint generated always as identity primary key,
  user_id         uuid not null default auth.uid() references auth.users on delete cascade,
  taken_at        timestamptz not null default now(),
  balance_cents   bigint not null,  -- the card balance Superwallet shows
  records_cents   bigint not null,  -- what Ledger's card rows add up to, without the hold
  gap_cents       bigint not null,  -- balance minus records: the hold (negative = money kept back)
  pending_count   int not null,     -- payments authorized but not settled
  pending_cents   bigint not null,  -- their authorized amounts
  pending_fees_cents bigint not null,
  deposits_cents  bigint not null,  -- top-ups the sync counts
  payments_loaded int not null,     -- payments Superwallet had loaded in the page
  payments_total  int not null,     -- payments Superwallet says there are
  details         jsonb not null    -- the pending payments, the top-ups and the raw balance info
);

create index superwallet_snapshots_user_taken on public.superwallet_snapshots (user_id, taken_at desc);

alter table public.superwallet_snapshots enable row level security;
create policy "own rows" on public.superwallet_snapshots for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
