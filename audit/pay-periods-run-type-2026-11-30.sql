-- ============================================================================
-- pay_periods.run_type joins the period key — PROD-APPLY copy for the SHARED
-- PROD DB. Mirror of repo migration supabase/migrations/00000000000051.
-- ============================================================================
--
-- WHY: benefit runs (bonus / 13th month / health allowance) are separate
-- off-cycle batches. Two batches opened the same day share company + dates, so
-- the key needs run_type; "one open off-cycle batch" becomes one per run type.
--
-- HOW TO APPLY (Dashboard SQL Editor — NOT the migration CLI), in TWO steps:
--   STEP 1  now, BEFORE the app PR is merged. Additive: the deployed app keeps
--           working (new column has a default; the old key is still there).
--   STEP 2  AFTER the app PR is live on 3a.abbilabs.com. Drops the old
--           3-column key. From then on the RETIRED legacy admin app
--           (app/index.html Save draft / Lock) errors on its period upsert —
--           accepted by the owner 2026-11-30. The legacy contractor portal
--           only READS pay_periods and is unaffected.
-- The table is tiny, so plain CREATE UNIQUE INDEX (brief lock) is fine.

-- ============================== STEP 1 ======================================
alter table public.pay_periods
  add column if not exists run_type text not null default 'standard'
  constraint pay_periods_run_type_check
    check (run_type in ('standard', 'bonus', 'thirteenth', 'ha'));

comment on column public.pay_periods.run_type is
  'What the batch pays: standard (regular run or sessions off-cycle batch), or a dedicated off-cycle benefit run — bonus / thirteenth / ha. Part of the period key.';

create unique index if not exists pay_periods_company_dates_run_type_key
  on public.pay_periods (company_id, period_start, period_end, run_type);

-- Every existing row is 'standard', so this is the same rule as before.
drop index if exists public.pay_periods_off_cycle_open_uniq;
create unique index pay_periods_off_cycle_open_uniq
  on public.pay_periods (company_id, run_type)
  where kind = 'off_cycle' and state = 'open';

-- Verify step 1 — expect one row: run_type | text | NO | 'standard'::text
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'pay_periods' and column_name = 'run_type';

-- ============================== STEP 2 ======================================
-- Only after the app PR is deployed (its upsert names the 4-column key).
alter table public.pay_periods
  drop constraint if exists pay_periods_company_id_period_start_period_end_key;

-- Verify step 2 — expect pay_periods_company_dates_run_type_key and
-- pay_periods_off_cycle_open_uniq, and NOT the ..._period_end_key constraint:
select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'pay_periods' and indexdef ilike '%unique%';

-- ROLLBACK (only while no two periods share company + dates):
--   alter table public.pay_periods add constraint
--     pay_periods_company_id_period_start_period_end_key
--     unique (company_id, period_start, period_end);
--   drop index if exists public.pay_periods_off_cycle_open_uniq;
--   create unique index pay_periods_off_cycle_open_uniq
--     on public.pay_periods (company_id) where kind = 'off_cycle' and state = 'open';
--   drop index if exists public.pay_periods_company_dates_run_type_key;
--   alter table public.pay_periods drop column if exists run_type;
