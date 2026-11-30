-- ============================================================================
-- off_cycle_pay_items learns the benefit lines — PROD-APPLY copy for the SHARED
-- PROD DB. Mirror of repo migration supabase/migrations/00000000000052.
-- ============================================================================
--
-- WHY: a bonus / 13th month / health allowance run is an off-cycle batch, paid
-- from ledger rows. This adds the three row types and lets one contractor have
-- a 13th line and an HA line dated the same day.
--
-- HOW TO APPLY (Dashboard SQL Editor — NOT the migration CLI), in ONE step, any
-- time before the "create a benefit run" screen ships. Additive for the
-- deployed app: it only widens what is allowed. Run the whole block together
-- (begin … commit) so the unique rule is never missing.

-- Pre-flight — expect 0 rows (no manual rows already share company+worker+date):
select company_id, worker_id, work_date, count(*)
from public.off_cycle_pay_items
where session_id is null
group by 1, 2, 3
having count(*) > 1;

begin;

alter table public.off_cycle_pay_items
  drop constraint if exists off_cycle_pay_items_basis_check;
alter table public.off_cycle_pay_items
  add constraint off_cycle_pay_items_basis_check
  check (basis in ('per_session', 'per_hour', 'salaried_hours', 'backpay',
                   'bonus', 'thirteenth', 'ha'));

drop index if exists public.off_cycle_manual_date_uniq;
create unique index off_cycle_manual_date_uniq
  on public.off_cycle_pay_items (company_id, worker_id, work_date, basis)
  where session_id is null;

commit;

-- Verify — expect the 7-value check, and the index ending in
-- (company_id, worker_id, work_date, basis) WHERE (session_id IS NULL):
select pg_get_constraintdef(oid) from pg_constraint
where conname = 'off_cycle_pay_items_basis_check';
select indexdef from pg_indexes
where schemaname = 'public' and indexname = 'off_cycle_manual_date_uniq';

-- ROLLBACK (only while no bonus / thirteenth / ha rows exist):
--   begin;
--   drop index if exists public.off_cycle_manual_date_uniq;
--   create unique index off_cycle_manual_date_uniq
--     on public.off_cycle_pay_items (company_id, worker_id, work_date)
--     where session_id is null;
--   alter table public.off_cycle_pay_items
--     drop constraint if exists off_cycle_pay_items_basis_check;
--   alter table public.off_cycle_pay_items
--     add constraint off_cycle_pay_items_basis_check
--     check (basis in ('per_session', 'per_hour', 'salaried_hours', 'backpay'));
--   commit;
