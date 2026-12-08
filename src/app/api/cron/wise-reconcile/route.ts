import { NextResponse } from 'next/server';
import { createServiceClient } from '@/db/clients/service';
import { getEmployerCompanyId } from '@/server/company';
import { isValidCronRequest } from '@/server/cron';
import { env } from '@/server/env';
import { servicePoll } from '@/server/wise/service';
import { syncUnrecorded } from '@/server/wise/unclaimed';

// Wise API + service-role client require the Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Scheduled Wise reconcile — app-owned (owner decision 2026-08-29; previously
 * the cron path was reserved for the Deno edge function, which was never
 * scheduled in prod). Runs the same servicePoll as the admin "Check statuses"
 * button: draft-only, flips payments to 'sent' on terminal Wise success with
 * Wise's real dates. DRAFT-ONLY money safety — no funding endpoint is ever
 * called. Gated by x-cron-secret.
 *
 * Then the outside-payment check: paid transfers to a saved recipient that no
 * payment row holds are stored for the operator (Overview + Review & Recon
 * Batches). Its own try — a failure there must not report the reconcile as failed.
 */
export async function POST(req: Request): Promise<NextResponse> {
  if (!isValidCronRequest(req)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }
  // Fail fast on a misconfigured deploy (mirrors the edge fn): without a token
  // every transfer lookup lands in 'unknown' and the run would report a bogus
  // markedPaid:0 success while reconciling nothing.
  if (!env.WISE_API_TOKEN) {
    return NextResponse.json(
      { ok: false, error: 'WISE_API_TOKEN not set — cannot reconcile' },
      { status: 500 },
    );
  }
  try {
    const db = createServiceClient();
    const r = await servicePoll(db);
    let unrecorded: { found: number; open: number } | { error: string };
    try {
      const companyId = await getEmployerCompanyId(db);
      unrecorded = companyId
        ? await syncUnrecorded(db, companyId)
        : { error: 'no employer company' };
    } catch (err) {
      unrecorded = { error: err instanceof Error ? err.message : String(err) };
    }
    return NextResponse.json({
      ok: true,
      checked: r.checked,
      markedPaid: r.markedPaid,
      failed: r.failed,
      inFlight: r.inFlight,
      unknown: r.unknown,
      unrecorded,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
