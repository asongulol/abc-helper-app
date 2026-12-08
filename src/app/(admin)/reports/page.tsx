import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ContractorReport } from '@/components/reports/ContractorReport';
import { ReportsClient } from '@/components/reports/ReportsClient';
import { createServerSupabase } from '@/db/clients/server';
import { fetchRates } from '@/db/queries/payroll';
import { fetchContractorExtras, fetchSavedReports } from '@/db/queries/reports';
import { fetchRoster } from '@/db/queries/workers';
import { getReportsData } from '@/server/actions/reports-detail';
import { getCurrentAdmin } from '@/server/auth/admin';
import { getSelectedCompanyId } from '@/server/company';

export const metadata: Metadata = {
  title: 'Reports — Aaron Anderson E.H.S. LLC',
};

export default async function ReportsPage() {
  const admin = await getCurrentAdmin();
  if (!admin) redirect('/login');

  const companyId = await getSelectedCompanyId();
  if (!companyId) {
    return (
      <div className="card">
        <h2>Reports</h2>
        <p className="sub">No company selected. Please contact the owner.</p>
      </div>
    );
  }

  // The report builder reads the roster, rates and profile extras — the same
  // RLS reads the Contractors screen makes (the roster is already cached for
  // the ⌘K palette).
  const db = await createServerSupabase();
  const roster = await fetchRoster(db, companyId);
  const [res, rates, savedReports, extras] = await Promise.all([
    getReportsData(companyId),
    fetchRates(db, companyId),
    fetchSavedReports(db, companyId),
    fetchContractorExtras(
      db,
      companyId,
      roster.map((w) => w.workerId),
    ),
  ]);
  if (!res.ok) {
    return (
      <div className="card">
        <h2>Reports</h2>
        <p className="sub">{res.error}</p>
      </div>
    );
  }

  return (
    <>
      <ReportsClient companyId={companyId} data={res.data} />
      <ContractorReport
        companyId={companyId}
        savedReports={savedReports}
        roster={roster}
        rates={rates}
        extras={extras}
        summary={res.data.summary}
        today={new Date().toISOString().slice(0, 10)}
      />
    </>
  );
}
