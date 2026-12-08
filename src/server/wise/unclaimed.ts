/**
 * Wise transfers the app knows nothing about — money sent from the Wise site
 * to a contractor's saved recipient, with no payment row holding it. The
 * owner's 13th-month advance to a contractor (2026-12) is the case that made
 * this: the transfer existed, its reference said what it was, and the 13th
 * run still offered the full amount because nothing in the app recorded it.
 *
 *   serviceUnclaimedTransfers  — read-only: the list, each with what its
 *                                reference suggests it was for.
 *   importUnclaimedTransfer    — record one as an outside payment and link the
 *                                transfer to that row, in one step.
 *
 * The matcher (plan-match.ts) works the other way round — from payment rows
 * that lack a transfer. A transfer that matches one of THOSE is flagged
 * `likelyRow` here: link it on the period instead of importing it twice.
 */

import 'server-only';
import { officeToday } from '@/db/queries/payroll';
import {
  fetchClaimedTransferIds,
  fetchTrackedRecipients,
  fetchUnlinkedRows,
  findPaymentByTransferId,
} from '@/db/queries/wise';
import { bestSentDate } from '@/lib/wise/dates';
import { referenceDesignation } from '@/lib/wise/reference';
import { WISE_PAID_STATES } from '@/lib/wise/types';
import { logEvent } from '@/server/audit';
import { recordOutsidePayment } from '@/server/outside-payment';
import type { PayrollDeps } from '@/server/payroll';
import type { ImportWiseTransferInput, OutsideDesignationKind } from '@/types/schemas/payroll';
import { realWiseApi, type WiseApi } from './api';
import { mapLimit } from './plan-match';
import { serviceLinkTransfer } from './service';

const DAY_MS = 86_400_000;
/** findPaymentByTransferId wants a row to exclude; an import has none yet. */
const NO_PAYMENT = '00000000-0000-0000-0000-000000000000';

export interface UnclaimedTransfer {
  transferId: string;
  workerId: string;
  name: string;
  amountPhp: number;
  /** Office-calendar day the money left Wise. */
  paidOn: string;
  reference: string | null;
  /** What the reference says it was for; null = says nothing, the admin decides. */
  suggestedKind: OutsideDesignationKind | null;
  /** An unlinked row of this contractor for the same amount, on a period this
   *  transfer could have paid — almost certainly the same money. */
  likelyRow: { periodStart: string; periodEnd: string } | null;
}

/**
 * Paid Wise transfers since `fromIso` (default: 90 days) that went to a saved
 * recipient of one of this company's contractors and that no payment row holds.
 */
export async function serviceUnclaimedTransfers(
  db: PayrollDeps['serviceDb'],
  companyId: string,
  opts: { fromIso?: string | undefined; nowMs?: number | undefined } = {},
  api: WiseApi = realWiseApi,
): Promise<UnclaimedTransfer[]> {
  const now = opts.nowMs ?? Date.now();
  const toIso = new Date(now).toISOString();
  const fromIso = opts.fromIso ?? new Date(now - 90 * DAY_MS).toISOString();
  const [tracked, claimed, all] = await Promise.all([
    fetchTrackedRecipients(db, companyId),
    fetchClaimedTransferIds(db),
    api.listTransfers({ fromIso, toIso }),
  ]);
  const open = all.filter(
    (t) =>
      WISE_PAID_STATES.has(t.status) &&
      !claimed.has(String(t.id)) &&
      tracked.has(String(t.targetAccount ?? '')),
  );
  if (open.length === 0) return [];

  // The reference only comes back on the detail endpoint — one call each.
  const details = await mapLimit(open, 5, (t) => api.getTransfer(t.id));
  const unlinked = await fetchUnlinkedRows(db, companyId, [
    ...new Set(open.map((t) => tracked.get(String(t.targetAccount))?.workerId ?? '')),
  ]);

  const out: UnclaimedTransfer[] = [];
  for (const [i, t] of open.entries()) {
    const who = tracked.get(String(t.targetAccount));
    const d = details[i];
    const sentIso = (d && bestSentDate(d.dates)) ?? t.created ?? t.createdAt ?? null;
    const amountPhp = Number(d?.targetValue ?? t.targetValue ?? t.targetAmount ?? 0);
    if (!who || !sentIso || !(amountPhp > 0)) continue;
    const sentMs = new Date(sentIso).getTime();
    // ponytail: same amount, sent from the period's start to 45 days past its
    // end. Rows already pointing at a dead draft are not seen (they have a
    // transfer id) — widen to those if the hint misses real cases.
    const row = unlinked.find(
      (r) =>
        r.workerId === who.workerId &&
        Math.abs(r.netPhp - amountPhp) < 0.005 &&
        sentMs >= Date.parse(`${r.periodStart}T00:00:00Z`) &&
        sentMs <= Date.parse(`${r.periodEnd}T00:00:00Z`) + 45 * DAY_MS,
    );
    const reference = d?.reference ?? null;
    out.push({
      transferId: String(t.id),
      workerId: who.workerId,
      name: who.name,
      amountPhp,
      paidOn: officeToday(new Date(sentIso)),
      reference,
      suggestedKind: referenceDesignation(reference),
      likelyRow: row ? { periodStart: row.periodStart, periodEnd: row.periodEnd } : null,
    });
  }
  return out.sort((a, b) => b.paidOn.localeCompare(a.paidOn) || a.name.localeCompare(b.name));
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

  await logEvent({
    companyId: input.companyId,
    action: 'wise_match',
    entity: 'payments',
    detail: { kind: 'import', paymentId, transferId: id, amount_php: amountPhp, paid_on: paidOn },
  });
  return { paymentId, periodId, amountPhp, paidOn };
}
