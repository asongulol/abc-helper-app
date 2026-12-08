-- ---------------------------------------------------------------------------
-- Wise transfers the app has no payment row for — the "not recorded" inbox.
--
-- The scheduled Wise check (/api/cron/wise-reconcile, every 6h) and the
-- on-demand "Check Wise" button both write here: one row per paid transfer
-- that went to a contractor's saved Wise recipient and that no payment holds.
-- The Overview queue and the Review & Recon Batches card read it, so the
-- operator is told without anyone calling Wise on a page load.
--
-- A row leaves when the transfer is recorded or linked (deleted), or stays as
-- 'ignored' when the operator says it is not payroll (a loan, a gift) so it
-- stops being reported.
--
-- Additive: a new table, nothing existing touched. Writes go through the
-- service role behind an admin check (same as every other Wise write); admins
-- read it under RLS for the Overview count.
-- ---------------------------------------------------------------------------
BEGIN;

CREATE TABLE IF NOT EXISTS public.wise_unrecorded_transfers (
  transfer_id   text PRIMARY KEY,
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  worker_id     uuid NOT NULL REFERENCES public.workers(id) ON DELETE CASCADE,
  amount_php    numeric(12,2) NOT NULL CHECK (amount_php > 0),
  paid_on       date NOT NULL,
  reference     text,
  status        text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'ignored')),
  found_at      timestamptz NOT NULL DEFAULT now(),
  ignored_at    timestamptz,
  ignored_by    text,
  ignore_reason text
);

CREATE INDEX IF NOT EXISTS wise_unrecorded_transfers_company_status_idx
  ON public.wise_unrecorded_transfers (company_id, status);

COMMENT ON TABLE public.wise_unrecorded_transfers IS
  'Paid Wise transfers to a contractor''s saved recipient that no payments row holds. Filled by the Wise check; a row is deleted once recorded or linked, or kept as ignored.';

ALTER TABLE public.wise_unrecorded_transfers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS wise_unrecorded_transfers_read ON public.wise_unrecorded_transfers;
CREATE POLICY wise_unrecorded_transfers_read ON public.wise_unrecorded_transfers
  FOR SELECT TO authenticated
  USING (public.admin_can_see_worker(worker_id));

-- Match the baseline grant convention (RLS is the gate, not the grant).
GRANT ALL ON TABLE public.wise_unrecorded_transfers TO anon;
GRANT ALL ON TABLE public.wise_unrecorded_transfers TO authenticated;
GRANT ALL ON TABLE public.wise_unrecorded_transfers TO service_role;

COMMIT;

-- ROLLBACK:
--   DROP TABLE IF EXISTS public.wise_unrecorded_transfers;
