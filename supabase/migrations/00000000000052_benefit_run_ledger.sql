-- ============================================================================
-- Benefit runs, slice 2a — the ledger learns the three benefit lines
-- ----------------------------------------------------------------------------
-- A benefit run (pay_periods.run_type = bonus / thirteenth / ha, migration 51)
-- is an off-cycle batch, and an off-cycle batch row is rebuilt ONLY from
-- off_cycle_pay_items — Recalculate prunes any row with no ledger item. So a
-- benefit line has to be a ledger row: basis = the run's type, one row per
-- contractor per run, work_date = the run's date, amount_php = what the admin
-- confirmed, description = the reason when it differs from the pre-fill.
-- The engine routes these to payments.bonus_php / thirteenth_month_php /
-- health_allowance_php (not off_cycle_php), so reports and the receipt read
-- them where they already look.
--
-- off_cycle_manual_date_uniq gains `basis`: a 13th run and an HA run opened
-- the same day both carry a row for the same contractor and date, which the
-- old (company, worker, work_date) key rejected. No designed guard is lost:
--   * manual per_session / per_hour — a contractor has one pay model
--   * salaried_hours (keyed on period_end) vs backpay (keyed on period_start)
--     never shared a date
-- and it remains the hard double-pay guard: one line per contractor per
-- benefit run.
--
-- ⚠️ Do NOT `db push` to shared prod — apply audit/benefit-run-ledger-2026-11-30.sql
-- in the SQL Editor BEFORE the code that inserts these rows deploys (slice 2b),
-- then record "00000000000052" in supabase/prod-applied.json.
-- ============================================================================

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

-- ROLLBACK (only while no bonus / thirteenth / ha rows exist, and no two
-- manual rows share company + worker + date):
--   drop index if exists public.off_cycle_manual_date_uniq;
--   create unique index off_cycle_manual_date_uniq
--     on public.off_cycle_pay_items (company_id, worker_id, work_date)
--     where session_id is null;
--   then re-add the four-value basis check.
