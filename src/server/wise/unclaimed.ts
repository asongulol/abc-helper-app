/**
 * Wise transfers the app knows nothing about — money sent from the Wise site
 * to a contractor's saved recipient, with no payment row holding it. The
 * owner's 13th-month advance to a contractor (2026-12) is the case that made
 * this: the transfer existed, its reference said what it was, and the 13th
 * run still offered the full amount because nothing in the app recorded it.
 *
 * The app now checks on its own (the 6-hourly Wise cron) and keeps what it
 * finds in `wise_unrecorded_transfers`, so the operator is TOLD — the Overview
 * queue and the Review & Recon Batches card read that table — and each finding
 * comes with a recommendation (src/lib/wise/recommend.ts) and an offer:
 *
 *   syncUnrecorded           — ask Wise, store what is new, drop what has
 *                              since been claimed. The only part that calls Wise
 *                              for a list.
 *   listUnrecorded           — the stored findings, each with its recommendation.
 *   importUnclaimedTransfer  — record one as an outside payment and link it.
 *   linkUnrecorded           — it paid a row the app already has: link it there.
 *   setUnrecordedIgnored     — not payroll (a loan, a gift): stop reporting it.
 *
 * The matcher (plan-match.ts) works the other way round — from payment rows
 * that lack a transfer.
 */

import 'server-only';
import { fetchRates, fetchRoster, officeToday } from '@/db/queries/payroll';
import {
  deleteUnrecorded,
  fetchClaimedTransferIds,
  fetchPaymentForLink,
  fetchTrackedRecipients,
  fetchUnlinkedRows,
  fetchUnrecorded,
  findPaymentByTransferId,
  insertUnrecorded,
} from '@/db/queries/wise';
import { payModelFor } from '@/lib/pay/expected-hours';
import { resolveRate } from '@/lib/pay/rates';
import { fullName } from '@/lib/payroll/mappers';
import { bestSentDate } from '@/lib/wise/dates';
import { type Recommendation, recommendFor } from '@/lib/wise/recommend';
import { WISE_PAID_STATES } from '@/lib/wise/types';
import { logEvent } from '@/server/audit';
import { recordOutsidePayment } from '@/server/outside-payment';
import type { PayrollDeps } from '@/server/payroll';
import type { ImportWiseTransferInput } from '@/types/schemas/payroll';
import { realWiseApi, type WiseApi } from './api';
import { mapLimit } from './plan-match';
import { serviceLinkTransfer } from './service';

type Db = PayrollDeps['serviceDb'];

const DAY_MS = 86_400_000;
/** How far back the scheduled check looks. */
export const UNRECORDED_SCAN_DAYS = 90;
/** findPaymentByTransferId wants a row to exclude; an import has none yet. */
const NO_PAYMENT = '00000000-0000-0000-0000-000000000000';

export interface UnrecordedTransfer {
  transferId: string;
  workerId: string;
  name: string;
  amountPhp: number;
  /** Office-calendar day the money left Wise. */
  paidOn: string;
  reference: string | null;
  status: 'new' | 'ignored';
  foundAt: string;
  ignoreReason: string | null;
  recommendation: Recommendation;
}

/** Paid transfers in the window, to a saved recipient, that no payment holds. */
const scanWise = async (
  db: Db,
  companyId: string,
  fromIso: string,
  toIso: string,
  api: WiseApi,
) => {
  const [tracked, claimed, all] = await Promise.all([
    fetchTrackedRecipients(db, companyId),
    fetchClaimedTransferIds(db),
    api.listTransfers({ fromIso, toIso }),
  ]);
  const open = all.flatMap((t) => {
    const who = tracked.get(String(t.targetAccount ?? ''));
    return who && WISE_PAID_STATES.has(t.status) && !claimed.has(String(t.id))
      ? [{ t, workerId: who.workerId }]
      : [];
  });
  return { open, claimed };
};

/**
 * Ask Wise and bring the stored findings up to date: new transfers are added,
 * and a stored one is dropped once a payment holds it, or when it sits inside
 * the scanned window and Wise no longer reports it as paid (bounced back).
 * Ignored findings stay ignored. Returns what this run added — "newly found"
 * is exactly that.
 */
export async function syncUnrecorded(
  db: Db,
  companyId: string,
  opts: { fromIso?: string | undefined; nowMs?: number | undefined } = {},
  api: WiseApi = realWiseApi,
): Promise<{ found: number; open: number }> {
  const now = opts.nowMs ?? Date.now();
  const fromIso = opts.fromIso ?? new Date(now - UNRECORDED_SCAN_DAYS * DAY_MS).toISOString();
  const [{ open, claimed }, stored] = await Promise.all([
    scanWise(db, companyId, fromIso, new Date(now).toISOString(), api),
    fetchUnrecorded(db, companyId),
  ]);
  const have = new Set(stored.map((s) => s.transferId));
  const openIds = new Set(open.map((o) => String(o.t.id)));

  // The reference only comes back on the detail endpoint — one call each, and
  // only for transfers not stored yet (the scheduled run re-sees the rest).
  const fresh = open.filter((o) => !have.has(String(o.t.id)));
  const details = await mapLimit(fresh, 5, (o) => api.getTransfer(o.t.id));
  const rows = fresh.flatMap(({ t, workerId }, i) => {
    const d = details[i];
    const sentIso = (d && bestSentDate(d.dates)) ?? t.created ?? t.createdAt ?? null;
    const amountPhp = Number(d?.targetValue ?? t.targetValue ?? t.targetAmount ?? 0);
    return sentIso && amountPhp > 0
      ? [
          {
            transferId: String(t.id),
            workerId,
            amountPhp,
            paidOn: officeToday(new Date(sentIso)),
            reference: d?.reference ?? null,
          },
        ]
      : [];
  });

  // A day of slack on the edge: `paidOn` is an office-calendar day, the scan
  // window is an instant.
  const scannedFrom = officeToday(new Date(Date.parse(fromIso) + DAY_MS));
  const gone = stored.filter(
    (s) => claimed.has(s.transferId) || (!openIds.has(s.transferId) && s.paidOn >= scannedFrom),
  );

  await insertUnrecorded(db, companyId, rows);
  await deleteUnrecorded(
    db,
    gone.map((g) => g.transferId),
  );
  const goneIds = new Set(gone.map((g) => g.transferId));
  return {
    found: rows.length,
    open:
      rows.length + stored.filter((s) => s.status === 'new' && !goneIds.has(s.transferId)).length,
  };
}

/** The stored findings (ignored ones included), newest first, each with what the
 *  app recommends doing with it. Reads the database only. */
export async function listUnrecorded(db: Db, companyId: string): Promise<UnrecordedTransfer[]> {
  const stored = await fetchUnrecorded(db, companyId);
  if (stored.length === 0) return [];
  const workerIds = [...new Set(stored.map((s) => s.workerId))];
  const [roster, rates, unlinked] = await Promise.all([
    fetchRoster(db, companyId),
    fetchRates(db, companyId),
    fetchUnlinkedRows(db, companyId, workerIds),
  ]);
  const byWorker = new Map(roster.map((r) => [r.workerId, r]));
  // One row can only be offered to one transfer.
  const offered = new Set<string>();
  return stored.map((s) => {
    const r = byWorker.get(s.workerId);
    const recommendation = recommendFor(s, {
      unlinked: unlinked.filter((u) => u.workerId === s.workerId && !offered.has(u.paymentId)),
      rate: resolveRate(rates, s.workerId, s.paidOn, s.paidOn),
      hireDate: r?.worker.hireDate ?? null,
      salaried: r ? payModelFor(r.contract, r.payBasis) === 'salaried' : false,
      thirteenthEligible: r?.worker.thirteenthMonthEligible ?? false,
      healthAllowanceEligible: r?.worker.healthAllowanceEligible ?? false,
    });
    if (recommendation.action === 'link') offered.add(recommendation.paymentId);
    return { ...s, name: (r && fullName(r.worker)) || s.workerId, recommendation };
  });
}

/**
 * Record an unclaimed transfer as an outside payment and link it. The admin
 * supplies only the intent (period, designations); who was paid, how much and
 * when are re-read from Wise here, never taken from the browser.
 */
export async function importUnclaimedTransfer(
  input: ImportWiseTransferInput,
  deps: PayrollDeps,
  api: WiseApi = realWiseApi,
): Promise<{ paymentId: string; periodId: string; amountPhp: number; paidOn: string }> {
  const { serviceDb } = deps;
  const id = input.transferId;

  const holder = await findPaymentByTransferId(serviceDb, id, NO_PAYMENT);
  if (holder)
    throw new Error(
      `Transfer ${id} is already on ${holder.workerName || 'a payment'} — nothing to import.`,
    );

  const detail = await api.getTransfer(id);
  if (!detail) throw new Error(`Wise transfer ${id} was not found on this account.`);
  if (!detail.status || !WISE_PAID_STATES.has(detail.status))
    throw new Error(
      `Wise transfer ${id} is ${detail.status ?? 'unknown'} — it has not paid anyone.`,
    );
  if (detail.targetCurrency && detail.targetCurrency !== 'PHP')
    throw new Error(`Wise transfer ${id} paid in ${detail.targetCurrency}, not PHP.`);

  const tracked = await fetchTrackedRecipients(serviceDb, input.companyId);
  if (tracked.get(String(detail.targetAccount ?? ''))?.workerId !== input.workerId)
    throw new Error("That transfer did not go to one of this contractor's saved Wise recipients.");

  const sentIso = bestSentDate(detail.dates) ?? detail.created;
  const amountPhp = Number(detail.targetValue ?? 0);
  if (!sentIso || !(amountPhp > 0))
    throw new Error(`Wise transfer ${id} has no amount or date to record.`);
  const paidOn = officeToday(new Date(sentIso));

  const { paymentId, periodId } = await recordOutsidePayment(
    {
      companyId: input.companyId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      workerId: input.workerId,
      amountPhp,
      paidOn,
      payoutMethod: 'wise',
      transferRef: `Wise #${id}`,
      designations: input.designations,
      reference:
        [detail.reference ? `"${detail.reference}"` : '', input.reference ?? '']
          .filter(Boolean)
          .join(' — ') || undefined,
    },
    deps,
  );
  // No window: the admin picked this transfer for this row, there is nothing
  // for the matcher's date guard to second-guess.
  await serviceLinkTransfer(serviceDb, paymentId, id, amountPhp, {}, api);
  await deleteUnrecorded(serviceDb, [id]);

  await logEvent({
    companyId: input.companyId,
    action: 'wise_match',
    entity: 'payments',
    detail: { kind: 'import', paymentId, transferId: id, amount_php: amountPhp, paid_on: paidOn },
  });
  return { paymentId, periodId, amountPhp, paidOn };
}

/**
 * The transfer paid a row the app already has: link it there instead of
 * recording the money a second time. Only for a stored finding, and only onto
 * a row of the same contractor in the same company.
 */
export async function linkUnrecorded(
  input: { companyId: string; transferId: string; paymentId: string },
  db: Db,
  api: WiseApi = realWiseApi,
): Promise<{ paymentId: string; amountPhp: number }> {
  const finding = (await fetchUnrecorded(db, input.companyId)).find(
    (f) => f.transferId === input.transferId,
  );
  if (!finding) throw new Error('That transfer is no longer waiting — check Wise again.');
  const row = await fetchPaymentForLink(db, input.paymentId);
  if (!row || row.companyId !== input.companyId || row.workerId !== finding.workerId)
    throw new Error("That payment is not this contractor's.");
  if (row.wiseTransferId)
    throw new Error(`That payment is already linked to transfer ${row.wiseTransferId}.`);

  const res = await serviceLinkTransfer(
    db,
    input.paymentId,
    input.transferId,
    row.netPhp,
    { reason: 'matched from the Wise check (same contractor, same amount)', note: row.note },
    api,
  );
  await deleteUnrecorded(db, [input.transferId]);
  await logEvent({
    companyId: input.companyId,
    action: 'wise_match',
    entity: 'payments',
    detail: {
      kind: 'link_unrecorded',
      paymentId: input.paymentId,
      transferId: input.transferId,
      wiseAmount: res.wiseAmount,
      dbAmount: res.dbAmount,
    },
  });
  return { paymentId: input.paymentId, amountPhp: res.wiseAmount };
}
