import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ProcessPay } from '@/components/process/ProcessPay';
import { ProcessShell } from '@/components/process/ProcessShell';
import { createServerSupabase } from '@/db/clients/server';
import { getPayfileDownloads } from '@/db/queries/audit';
import { countPendingTimeApprovals } from '@/db/queries/overview';
import { fetchPeriodSummaries } from '@/db/queries/payroll';
import { getProcessPayments } from '@/server/actions/payroll';
import { getCurrentAdmin } from '@/server/auth/admin';
import { getTrackerCompanyId } from '@/server/company';

export const metadata = {
  title: 'Process payroll — Aaron Anderson E.H.S. LLC',
};

export default async function ProcessPage({
  searchParams,
}: {
  searchParams: Promise<{ period?: string }>;
}) {
  const admin = await getCurrentAdmin();
  if (!admin) redirect('/login');

  const companyId = await getTrackerCompanyId();
  if (!companyId) {
    return (
      <div className="card">
        <h2>Process payroll</h2>
        <p className="sub">
          No employer company is configured. Add one in Config (kind = employer).
        </p>
      </div>
    );
  }

  const db = await createServerSupabase();
  const { period: periodId } = await searchParams;
  const allPeriods = await fetchPeriodSummaries(db, companyId);

  // Detail view: a specific locked/paid batch → the pay-execution panel.
  if (periodId) {
    const period = allPeriods.find((p) => p.id === periodId);
    if (period && (period.state === 'locked' || period.state === 'paid')) {
      const res = await getProcessPayments({ periodId: period.id, companyId });
      // Never fall through to an empty pay list on failure — it renders as "no
      // contractors in this view" for a batch that really has rows (RP-19).
      if (!res.ok) {
        return (
          <div className="card">
            <h2>Process payroll</h2>
            <div className="banner error" style={{ marginBottom: 12 }}>
              <span>
                <b>Could not load this batch&apos;s payments.</b> {res.error} Nothing has changed —
                reload to try again.
              </span>
            </div>
            <Link className="btn ghost sm" href="/process">
              ← Back to batches
            </Link>
          </div>
        );
      }
      // Cross-admin double-export guard (RP-59): the download record lives in
      // audit_log, so a second admin / another machine sees it. `null` = the
      // lookup itself failed — the panel says so rather than implying "never
      // downloaded", which would silently disarm the guard.
      const downloads = await getPayfileDownloads(db, period.id, admin.email).catch(() => null);

      return (
        <ProcessPay
          downloads={downloads}
          period={{
            id: period.id,
            periodStart: period.periodStart,
            periodEnd: period.periodEnd,
            payDate: period.payDate,
            state: period.state,
            kind: period.kind,
            runType: period.runType,
          }}
          companyId={companyId}
          initialPayments={res.data.payments}
          isOwner={admin.isOwner}
        />
      );
    }
    // Not found / not payable → fall through to the list.
  }

  const pending = await countPendingTimeApprovals(db, companyId);

  // Legacy "Process payroll": a LIST of locked-but-not-yet-paid batches.
  const ready = allPeriods.filter((p) => p.state === 'locked');
  // Paid batches stay reachable: a row's Via can change after the money moved.
  const paid = allPeriods
    .filter((p) => p.state === 'paid')
    .sort((a, b) => b.periodStart.localeCompare(a.periodStart));

  // Waiting-upstream prep (legacy `prep`): OPEN periods that actually have
  // payment rows (real calculated drafts), plus the count of pending time
  // entries in Time & Approval. Empty open periods are NOT counted.
  const drafts = allPeriods
    .filter((p) => p.state === 'open' && p.contractorCount > 0)
    .map((p) => ({ start: p.periodStart, end: p.periodEnd }))
    .sort((a, b) => (b.start || '').localeCompare(a.start || ''));

  return (
    <ProcessShell
      ready={ready}
      paid={paid}
      drafts={drafts}
      pending={pending}
      companyId={companyId}
      isOwner={admin.isOwner}
    />
  );
}
