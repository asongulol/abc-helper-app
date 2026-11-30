-- ============================================================================
-- Benefit runs, slice 1 — pay_periods.run_type joins the period key
-- ----------------------------------------------------------------------------
-- Owner decision 2026-11-30: bonus / 13th month / health allowance are paid in
-- SEPARATE dedicated off-cycle batches, open alongside the sessions batch and
-- each other. Off-cycle batches are dated start = end = the day they open, so
-- two opened the same day collide on (company_id, period_start, period_end),
-- and "one open off-cycle batch per employer" (migration 41) forbids a second.
--
-- run_type says what a batch is FOR. 'standard' = every period that exists
-- today (regular runs and the sessions off-cycle batch). It joins both rules:
--   * the period key becomes (company, start, end, run_type)
--   * one open off-cycle batch per (company, run_type)
--
-- ⚠️ Local/CI only — prod is hand-applied in TWO steps around the app deploy
-- (the deployed app upserts ON CONFLICT the old 3-column key until it ships);
-- see audit/pay-periods-run-type-2026-11-30.sql. The retired legacy admin app
-- (app/index.html) still names the old key in its upserts — owner accepted
-- that its Save draft / Lock errors after step 2.
-- ============================================================================

alter table public.pay_periods
  add column if not exists run_type text not null default 'standard'
  constraint pay_periods_run_type_check
    check (run_type in ('standard', 'bonus', 'thirteenth', 'ha'));

comment on column public.pay_periods.run_type is
  'What the batch pays: standard (regular run or sessions off-cycle batch), or a dedicated off-cycle benefit run — bonus / thirteenth / ha. Part of the period key.';

create unique index if not exists pay_periods_company_dates_run_type_key
  on public.pay_periods (company_id, period_start, period_end, run_type);

drop index if exists public.pay_periods_off_cycle_open_uniq;
create unique index pay_periods_off_cycle_open_uniq
  on public.pay_periods (company_id, run_type)
  where kind = 'off_cycle' and state = 'open';

alter table public.pay_periods
  drop constraint if exists pay_periods_company_id_period_start_period_end_key;

-- ROLLBACK (only while no two periods share company + dates):
--   alter table public.pay_periods add constraint
--     pay_periods_company_id_period_start_period_end_key
--     unique (company_id, period_start, period_end);
--   drop index if exists public.pay_periods_off_cycle_open_uniq;
--   create unique index pay_periods_off_cycle_open_uniq
--     on public.pay_periods (company_id) where kind = 'off_cycle' and state = 'open';
--   drop index if exists public.pay_periods_company_dates_run_type_key;
--   alter table public.pay_periods drop column if exists run_type;
