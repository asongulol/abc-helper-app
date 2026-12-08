-- ---------------------------------------------------------------------------
-- Saved reports — the report builder's named reports (Reports → Report builder).
--
-- One row per (company, name): which details are ticked, the status filter,
-- the year/month/day filter and the sort. Shared by every admin of the company.
-- Holds a report DEFINITION only — never contractor data.
--
-- Additive: a new table, nothing existing touched. Company admins read and
-- write it under RLS (is_company_admin), so no service-role write is needed.
-- The app tolerates the table being absent (no saved reports, save reports an
-- error), so the code may deploy before or after this runs.
-- ---------------------------------------------------------------------------
BEGIN;

CREATE TABLE IF NOT EXISTS public.saved_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  config      jsonb NOT NULL,
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

COMMENT ON TABLE public.saved_reports IS
  'Named report-builder definitions per company (ticked details + filters). No contractor data.';

ALTER TABLE public.saved_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS saved_reports_admin_all ON public.saved_reports;
CREATE POLICY saved_reports_admin_all ON public.saved_reports
  TO authenticated
  USING (public.is_company_admin(company_id))
  WITH CHECK (public.is_company_admin(company_id));

-- Match the baseline grant convention (RLS is the gate, not the grant).
GRANT ALL ON TABLE public.saved_reports TO anon;
GRANT ALL ON TABLE public.saved_reports TO authenticated;
GRANT ALL ON TABLE public.saved_reports TO service_role;

COMMIT;

-- ROLLBACK:
--   DROP TABLE IF EXISTS public.saved_reports;
