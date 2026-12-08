/**
 * Reports query module — payroll history reads for the Reports admin screen.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/db/types';
import {
  type ContractorExtras,
  type SavedReport,
  SavedReportSchema,
} from '@/lib/reports/contractor-report';
import { readRecipients } from '@/lib/wise/recipients';
import { selectAll } from './paging';
import { fetchWorkerClientsMap } from './workers';

type Db = SupabaseClient<Database>;

export type ReportPeriodRow = {
  periodId: string;
  periodStart: string;
  periodEnd: string;
  payDate: string | null;
  state: Database['public']['Enums']['pay_period_state'];
  /** Sum of gross_php in centavos. */
  totalGrossCentavos: number;
  /** Sum of health_allowance_php in centavos. */
  totalHaCentavos: number;
  /** Sum of thirteenth_month_php in centavos. */
  totalT13Centavos: number;
  /** Sum of net_php in centavos. */
  totalNetCentavos: number;
  contractorCount: number;
};

export type ReportContractorRow = {
  workerId: string;
  workerName: string;
  /** YTD gross in centavos. */
  ytdGrossCentavos: number;
  /** YTD HA in centavos. */
  ytdHaCentavos: number;
  /** YTD 13th month in centavos. */
  ytdT13Centavos: number;
  /** YTD net in centavos. */
  ytdNetCentavos: number;
  periodCount: number;
};

export type ReportPaymentRow = {
  paymentId: string;
  workerId: string;
  workerName: string;
  periodId: string;
  periodStart: string;
  periodEnd: string;
  grossCentavos: number;
  haCentavos: number;
  t13Centavos: number;
  pddCentavos: number;
  bonusCentavos: number;
  /** Informational performance shortfall (rate − gross); NOT subtracted from net. */
  shortfallCentavos: number;
  netCentavos: number;
  payoutMethod: string | null;
  status: Database['public']['Enums']['payment_status'];
};

/** Pay periods with summary totals in a date range (newest first). */
export const fetchReportPeriods = async (
  db: Db,
  companyId: string,
  fromDate: string,
  toDate: string,
): Promise<ReportPeriodRow[]> => {
  const { data: periods, error: pe } = await db
    .from('pay_periods')
    .select('id, period_start, period_end, pay_date, state')
    .eq('company_id', companyId)
    .gte('period_start', fromDate)
    .lte('period_end', toDate)
    .order('period_start', { ascending: false });
  if (pe) throw new Error(`pay_periods: ${pe.message}`);
  if (!periods?.length) return [];

  const periodIds = periods.map((p) => p.id);
  // Money totals: unbounded, a wide date range silently truncates at PostgREST's
  // max_rows and the period totals come out short. See selectAll.
  const pays = await selectAll(
    (from, to) =>
      db
        .from('payments')
        .select('pay_period_id, gross_php, health_allowance_php, thirteenth_month_php, net_php')
        .in('pay_period_id', periodIds)
        .order('id')
        .range(from, to),
    'payments (report periods)',
  );

  type Agg = {
    count: number;
    gross: number;
    ha: number;
    t13: number;
    net: number;
  };
  const byPeriod = new Map<string, Agg>();
  for (const p of pays) {
    const cur = byPeriod.get(p.pay_period_id) ?? {
      count: 0,
      gross: 0,
      ha: 0,
      t13: 0,
      net: 0,
    };
    cur.count += 1;
    cur.gross += Math.round(Number(p.gross_php ?? 0) * 100);
    cur.ha += Math.round(Number(p.health_allowance_php ?? 0) * 100);
    cur.t13 += Math.round(Number(p.thirteenth_month_php ?? 0) * 100);
    cur.net += Math.round(Number(p.net_php ?? 0) * 100);
    byPeriod.set(p.pay_period_id, cur);
  }

  return periods.map((p) => {
    const agg = byPeriod.get(p.id) ?? {
      count: 0,
      gross: 0,
      ha: 0,
      t13: 0,
      net: 0,
    };
    return {
      periodId: p.id,
      periodStart: p.period_start,
      periodEnd: p.period_end,
      payDate: p.pay_date,
      state: p.state,
      totalGrossCentavos: agg.gross,
      totalHaCentavos: agg.ha,
      totalT13Centavos: agg.t13,
      totalNetCentavos: agg.net,
      contractorCount: agg.count,
    };
  });
};

/** Per-contractor YTD totals for a company in a year. */
export const fetchContractorYtd = async (
  db: Db,
  companyId: string,
  year: number,
): Promise<ReportContractorRow[]> => {
  const fromDate = `${year}-01-01`;
  const toDate = `${year}-12-31`;

  const { data: periods, error: pe } = await db
    .from('pay_periods')
    .select('id')
    .eq('company_id', companyId)
    .gte('period_start', fromDate)
    .lte('period_end', toDate);
  if (pe) throw new Error(`pay_periods ytd: ${pe.message}`);
  if (!periods?.length) return [];

  const periodIds = periods.map((p) => p.id);
  // Same truncation risk as fetchReportPeriods — these are YTD money totals.
  const pays = await selectAll(
    (from, to) =>
      db
        .from('payments')
        .select(
          'worker_id, gross_php, health_allowance_php, thirteenth_month_php, net_php, workers(first_name, middle_name, last_name)',
        )
        .in('pay_period_id', periodIds)
        .eq('company_id', companyId)
        .order('id')
        .range(from, to),
    'payments (ytd totals)',
  );

  type Agg = {
    name: string;
    count: number;
    gross: number;
    ha: number;
    t13: number;
    net: number;
  };
  const byWorker = new Map<string, Agg>();
  for (const p of pays) {
    const cur = byWorker.get(p.worker_id) ?? {
      name: [p.workers?.first_name, p.workers?.middle_name, p.workers?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim(),
      count: 0,
      gross: 0,
      ha: 0,
      t13: 0,
      net: 0,
    };
    cur.count += 1;
    cur.gross += Math.round(Number(p.gross_php ?? 0) * 100);
    cur.ha += Math.round(Number(p.health_allowance_php ?? 0) * 100);
    cur.t13 += Math.round(Number(p.thirteenth_month_php ?? 0) * 100);
    cur.net += Math.round(Number(p.net_php ?? 0) * 100);
    byWorker.set(p.worker_id, cur);
  }

  return Array.from(byWorker.entries())
    .map(([workerId, agg]) => ({
      workerId,
      workerName: agg.name,
      ytdGrossCentavos: agg.gross,
      ytdHaCentavos: agg.ha,
      ytdT13Centavos: agg.t13,
      ytdNetCentavos: agg.net,
      periodCount: agg.count,
    }))
    .sort((a, b) => a.workerName.localeCompare(b.workerName));
};

/** Detailed payment rows for a date range (for CSV export). */
export const fetchReportPayments = async (
  db: Db,
  companyId: string,
  fromDate: string,
  toDate: string,
): Promise<ReportPaymentRow[]> => {
  const { data: periods, error: pe } = await db
    .from('pay_periods')
    .select('id, period_start, period_end')
    .eq('company_id', companyId)
    .gte('period_start', fromDate)
    .lte('period_end', toDate);
  if (pe) throw new Error(`pay_periods: ${pe.message}`);
  if (!periods?.length) return [];

  const periodMap = new Map(periods.map((p) => [p.id, p]));
  const periodIds = periods.map((p) => p.id);

  // The CSV export — truncation here drops whole contractors from the file.
  const pays = await selectAll(
    (from, to) =>
      db
        .from('payments')
        .select(
          'id, worker_id, pay_period_id, gross_php, health_allowance_php, thirteenth_month_php, pdd_lunch_php, bonus_php, deduction_php, net_php, payout_method, status, workers(first_name, middle_name, last_name)',
        )
        .in('pay_period_id', periodIds)
        .eq('company_id', companyId)
        .order('pay_period_id')
        .order('worker_id')
        .order('id')
        .range(from, to),
    'payments (report detail)',
  );

  return pays.map((p) => {
    const period = periodMap.get(p.pay_period_id);
    return {
      paymentId: p.id,
      workerId: p.worker_id,
      workerName: [p.workers?.first_name, p.workers?.middle_name, p.workers?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim(),
      periodId: p.pay_period_id,
      periodStart: period?.period_start ?? '',
      periodEnd: period?.period_end ?? '',
      grossCentavos: Math.round(Number(p.gross_php ?? 0) * 100),
      haCentavos: Math.round(Number(p.health_allowance_php ?? 0) * 100),
      t13Centavos: Math.round(Number(p.thirteenth_month_php ?? 0) * 100),
      pddCentavos: Math.round(Number(p.pdd_lunch_php ?? 0) * 100),
      bonusCentavos: Math.round(Number(p.bonus_php ?? 0) * 100),
      shortfallCentavos: Math.round(Number(p.deduction_php ?? 0) * 100),
      netCentavos: Math.round(Number(p.net_php ?? 0) * 100),
      payoutMethod: p.payout_method,
      status: p.status,
    };
  });
};

// ---------------------------------------------------------------------------
// Report builder — contractor details that live outside the roster row
// ---------------------------------------------------------------------------

const day = (ts: string | null | undefined): string => (ts ?? '').slice(0, 10);

/**
 * Per-worker extras for the report builder, pre-rendered as text: engagement
 * dates, clients, Wise recipients, documents on file, the contract of record,
 * portal login and onboarding. All RLS reads (admin_can_see_worker), the same
 * rows the contractor profile tabs show.
 *
 * ponytail: unpaged — each read is far under PostgREST's 1000-row cap for one
 * company (documents is the largest, a handful per worker). Page with
 * selectAll if a company ever nears ~100 contractors.
 */
export const fetchContractorExtras = async (
  db: Db,
  companyId: string,
  workerIds: string[],
): Promise<Record<string, ContractorExtras>> => {
  const out: Record<string, ContractorExtras> = {};
  if (workerIds.length === 0) return out;
  const at = (id: string): ContractorExtras => {
    out[id] ??= {};
    return out[id];
  };

  const [links, clients, docs, contracts, logins, onboarding] = await Promise.all([
    db
      .from('worker_companies')
      .select(
        'worker_id, started_on, ended_on, hubstaff_user_id, workers(created_at, wise_recipients, wise_recipient_id, wise_recipient_uuid)',
      )
      .eq('company_id', companyId),
    fetchWorkerClientsMap(db, workerIds),
    db
      .from('documents')
      .select('worker_id, kind, title, review_status, expires_on')
      .in('worker_id', workerIds)
      .not('storage_path', 'is', null)
      .order('kind'),
    db
      .from('contract_versions')
      .select(
        'worker_id, version, effective_from, signed_at, countersigned_at, notice_days, position, schedule',
      )
      .eq('company_id', companyId)
      .eq('status', 'active'),
    db
      .from('contractor_logins')
      .select('worker_id, email, status, last_login_at')
      .in('worker_id', workerIds),
    db
      .from('onboarding_progress')
      .select('worker_id, current_stage, completed_at, stalled')
      .in('worker_id', workerIds),
  ]);
  for (const r of [links, docs, contracts, logins, onboarding]) {
    if (r.error) throw new Error(`contractor report: ${r.error.message}`);
  }

  for (const l of links.data ?? []) {
    const x = at(l.worker_id);
    x.startedOn = l.started_on ?? '';
    x.endedOn = l.ended_on ?? '';
    x.hubstaffUserId = l.hubstaff_user_id == null ? '' : String(l.hubstaff_user_id);
    if (l.workers) {
      x.profileCreated = day(l.workers.created_at);
      x.wiseRecipients = readRecipients(l.workers)
        .map((e, i) => `${e.label}${e.id != null ? ` #${e.id}` : ''}${i === 0 ? ' (default)' : ''}`)
        .join('; ');
    }
  }
  for (const [id, names] of Object.entries(clients)) at(id).clients = names.join(', ');
  for (const d of docs.data ?? []) {
    const x = at(d.worker_id);
    const one = `${d.title || d.kind} (${d.review_status}${d.expires_on ? `, expires ${d.expires_on}` : ''})`;
    x.documents = x.documents ? `${x.documents}; ${one}` : one;
  }
  for (const c of contracts.data ?? []) {
    Object.assign(at(c.worker_id), {
      contractVersion: `v${c.version}`,
      contractEffective: c.effective_from,
      contractSigned: day(c.signed_at),
      contractCountersigned: day(c.countersigned_at),
      noticeDays: String(c.notice_days),
      position: c.position ?? '',
      schedule: c.schedule ?? '',
    } satisfies ContractorExtras);
  }
  for (const l of logins.data ?? []) {
    Object.assign(at(l.worker_id), {
      portalEmail: l.email ?? '',
      portalStatus: l.status,
      lastLogin: day(l.last_login_at),
    } satisfies ContractorExtras);
  }
  for (const o of onboarding.data ?? []) {
    Object.assign(at(o.worker_id), {
      onboardingStage: o.current_stage + (o.stalled ? ' (stalled)' : ''),
      onboardingCompleted: day(o.completed_at),
    } satisfies ContractorExtras);
  }
  return out;
};

/**
 * The company's saved report-builder definitions, by name.
 *
 * Returns none on a read error instead of throwing: the code can deploy before
 * migration 54 creates the table, and the Reports page must still render. Rows
 * whose config no longer parses (a detail was renamed) are skipped.
 */
export const fetchSavedReports = async (db: Db, companyId: string): Promise<SavedReport[]> => {
  const { data, error } = await db
    .from('saved_reports')
    .select('name, config')
    .eq('company_id', companyId)
    .order('name');
  if (error) return [];
  return (data ?? []).flatMap((r) => {
    const parsed = SavedReportSchema.safeParse({ ...(r.config as object), name: r.name });
    return parsed.success ? [parsed.data] : [];
  });
};
