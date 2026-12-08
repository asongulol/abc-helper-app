'use server';

/**
 * Reports server actions. The per-payment detail export needs a server-only
 * query (RLS user client), so the client component fetches the rows through
 * this action and builds the CSV in the browser.
 */

import { z } from 'zod';
import { createServerSupabase } from '@/db/clients/server';
import {
  fetchReportPayments,
  fetchSavedReports,
  type ReportPaymentRow,
} from '@/db/queries/reports';
import { humanizeError } from '@/lib/errors';
import { type SavedReport, SavedReportSchema } from '@/lib/reports/contractor-report';
import type { ActionResult } from '@/server/actions/portal-admin';
import { getCurrentAdmin } from '@/server/auth/admin';
import { IsoDateSchema } from '@/types/schemas/payroll';
import { uuid } from '@/types/schemas/uuid';

const DetailExportSchema = z.object({
  companyId: uuid(),
  fromDate: IsoDateSchema,
  toDate: IsoDateSchema,
});

/** Payment-level rows for the detail CSV export, scoped to the admin's company. */
export async function getReportDetail(
  args: unknown,
): Promise<ActionResult<{ rows: ReportPaymentRow[] }>> {
  const admin = await getCurrentAdmin();
  if (!admin) return { ok: false, error: 'Not signed in as an admin.' };

  const parsed = DetailExportSchema.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid input.',
    };
  }
  const { companyId, fromDate, toDate } = parsed.data;
  if (!admin.isOwner && !admin.companyIds.includes(companyId)) {
    return { ok: false, error: 'No access to this company.' };
  }

  try {
    const db = await createServerSupabase();
    const rows = await fetchReportPayments(db, companyId, fromDate, toDate);
    return { ok: true, data: { rows } };
  } catch (err) {
    return {
      ok: false,
      error: humanizeError(err, 'Export failed.'),
    };
  }
}

const CompanyIdSchema = uuid();

/**
 * Save (or overwrite, by name) a report-builder definition for the company, or
 * delete one. Both return the company's saved reports as they now stand. RLS
 * (is_company_admin) is the gate; the checks here only give a clearer message.
 */
async function changeSavedReports(
  companyIdArg: unknown,
  change: (
    db: Awaited<ReturnType<typeof createServerSupabase>>,
    companyId: string,
    email: string,
  ) => PromiseLike<{ error: { message: string } | null }>,
): Promise<ActionResult<{ saved: SavedReport[] }>> {
  const admin = await getCurrentAdmin();
  if (!admin) return { ok: false, error: 'Not signed in as an admin.' };
  const companyId = CompanyIdSchema.safeParse(companyIdArg);
  if (!companyId.success) return { ok: false, error: 'Invalid company.' };
  if (!admin.isOwner && !admin.companyIds.includes(companyId.data)) {
    return { ok: false, error: 'No access to this company.' };
  }
  try {
    const db = await createServerSupabase();
    const { error } = await change(db, companyId.data, admin.email);
    if (error) throw new Error(error.message);
    return { ok: true, data: { saved: await fetchSavedReports(db, companyId.data) } };
  } catch (err) {
    return { ok: false, error: humanizeError(err, 'Could not update saved reports.') };
  }
}

export async function saveReport(
  companyId: unknown,
  report: unknown,
): Promise<ActionResult<{ saved: SavedReport[] }>> {
  const parsed = SavedReportSchema.safeParse(report);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid report.' };
  }
  const { name, ...config } = parsed.data;
  return changeSavedReports(companyId, (db, cid, email) =>
    db.from('saved_reports').upsert(
      {
        company_id: cid,
        name,
        config,
        updated_by: email,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'company_id,name' },
    ),
  );
}

export async function deleteSavedReport(
  companyId: unknown,
  name: unknown,
): Promise<ActionResult<{ saved: SavedReport[] }>> {
  if (typeof name !== 'string' || !name) return { ok: false, error: 'Invalid report name.' };
  return changeSavedReports(companyId, (db, cid) =>
    db.from('saved_reports').delete().eq('company_id', cid).eq('name', name),
  );
}
