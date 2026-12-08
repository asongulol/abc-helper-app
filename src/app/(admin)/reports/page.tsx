import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ContractorReport } from '@/components/reports/ContractorReport';
import { ReportsClient } from '@/components/reports/ReportsClient';
import { createServerSupabase } from '@/db/clients/server';
import { fetchRates } from '@/db/queries/payroll';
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

  // Roster + rates feed the custom contractor report — the same RLS reads the
  // Contractors screen makes (the roster is already cached for the ⌘K palette).
  const db = await createServerSupabase();
  const [res, roster, rates] = await Promise.all([
    getReportsData(companyId),
    fetchRoster(db, companyId),
    fetchRates(db, companyId),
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
        roster={roster}
        rates={rates}
        today={new Date().toISOString().slice(0, 10)}
      />
    </>
  );
}
