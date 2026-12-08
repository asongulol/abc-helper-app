/**
 * Wise payout DB reads and writes.
 *
 * All callers pass an already-created SupabaseClient (ADR-0002/0003 — no
 * inline queries in actions/routes). The service layer (src/server/wise/service.ts)
 * always passes the SERVICE client here — AFTER the role check in the action
 * layer — because these writes bypass RLS (wise_transfer_id, wise_locked_at,
 * wise_dates, status are not writable by the user client's RLS policy).
 * The service client is intentionally not created inside this module so that
 * the query functions remain testable with a mock client.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/db/types';
import { readRecipients } from '@/lib/wise/recipients';
import type { WiseDates } from '@/lib/wise/types';
import { selectAll } from './paging';

type Db = SupabaseClient<Database>;

// ─── types ─────────────────────────────────────────────────────────────────────

export interface PollPayment {
  id: string;
  worker_id: string;
  pay_period_id: string;
  wise_transfer_id: string;
  status: Database['public']['Enums']['payment_status'];
  net_php: number | null;
  note: string | null;
}

export interface MatchPayment {
  id: string;
  worker_id: string;
  pay_period_id: string;
  wise_transfer_id: string | null;
  status: Database['public']['Enums']['payment_status'];
  net_php: number | null;
  original_net_php: number | null;
  payout_method: Database['public']['Enums']['payout_method'] | null;
  /** When the app marked the payment paid — anchors the matcher's window. */
  paid_at: string | null;
  workers: {
    wise_recipient_id: number | null;
    wise_recipient_uuid: string | null;
    wise_recipients: Json | null;
    first_name: string;
    middle_name: string | null;
    last_name: string;
  } | null;
  pay_periods: {
    pay_date: string | null;
    period_start: string;
    period_end: string;
    state: Database['public']['Enums']['pay_period_state'];
  } | null;
}

export interface DraftPayment {
  id: string;
  worker_id: string;
  net_php: number | null;
  wise_transfer_id: string | null;
  status: string;
  paid_at: string | null;
  workers: {
    wise_recipient_id: number | null;
    wise_recipient_uuid: string | null;
    /** jsonb [{id, uuid, label}] — priority list, failovers for the draft. */
    wise_recipients: unknown;
    first_name: string;
    last_name: string;
  } | null;
}

// ─── poll queries ──────────────────────────────────────────────────────────────

/**
 * Fetch payments that have a wise_transfer_id (already drafted in Wise) and
 * are eligible to be reconciled. Used by the `poll` action.
 *
 * @param onlyDrafts  When true (default), restricts to status='draft' — fast
 *                    and idempotent — plus, with `sentSince`, the 'sent' rows
 *                    paid on or after it (a sent transfer can still bounce,
 *                    #90 B). Pass false to re-check every 'sent' row.
 * @param payPeriodId Optional scope to a single period.
 */
export const fetchPollPayments = async (
  db: Db,
  opts: { onlyDrafts: boolean; payPeriodId?: string; sentSince?: string },
): Promise<PollPayment[]> => {
  const cols = 'id, worker_id, pay_period_id, wise_transfer_id, status, net_php, note';
  let q = db.from('payments').select(cols).not('wise_transfer_id', 'is', null);
  if (opts.onlyDrafts) q = q.eq('status', 'draft');
  if (opts.payPeriodId) q = q.eq('pay_period_id', opts.payPeriodId);

  const { data, error } = await q;
  if (error) throw new Error(`payments (poll): ${error.message}`);
  const rows = [...(data ?? [])];

  if (opts.onlyDrafts && opts.sentSince) {
    let r = db
      .from('payments')
      .select(cols)
      .not('wise_transfer_id', 'is', null)
      .eq('status', 'sent')
      .gte('paid_at', opts.sentSince);
    if (opts.payPeriodId) r = r.eq('pay_period_id', opts.payPeriodId);
    const { data: recent, error: rErr } = await r;
    if (rErr) throw new Error(`payments (poll, recent sent): ${rErr.message}`);
    rows.push(...(recent ?? []));
  }

  return rows.map((row) => ({
    id: row.id,
    worker_id: row.worker_id,
    pay_period_id: row.pay_period_id,
    wise_transfer_id: row.wise_transfer_id as string,
    status: row.status,
    net_php: row.net_php,
    note: row.note,
  }));
};

/**
 * Mark a payment as 'sent' with the real sent date from Wise plus the
 * wise_dates triple and an auto-lock. Idempotent — safe to call multiple times.
 */
export const markPaymentSent = async (
  db: Db,
  paymentId: string,
  paidAt: string,
  wiseDates: WiseDates,
  nowIso: string,
): Promise<void> => {
  const { error } = await db
    .from('payments')
    .update({
      status: 'sent',
      paid_at: paidAt,
      wise_dates: wiseDates as unknown as Json,
      wise_locked_at: nowIso,
    })
    .eq('id', paymentId);
  if (error) throw new Error(`markPaymentSent(${paymentId}): ${error.message}`);
};

/**
 * Record a transfer that came back AFTER the row was marked sent: the money did
 * not land, so the row is unpaid again (#90 B). `failed` is the enum's own word
 * for it — the attention list, the status pills and Mark paid already know it.
 * The transfer id and dates stay as the evidence; the note says what Wise
 * reported and when. Unlink (dead transfers unlink freely) and re-send.
 */
export const markPaymentFailed = async (
  db: Db,
  payment: { id: string; wise_transfer_id: string; note: string | null },
  wiseStatus: string,
  nowIso: string,
): Promise<void> => {
  const line = `Wise transfer ${payment.wise_transfer_id} is ${wiseStatus} (poll ${nowIso.slice(0, 10)}) — the money did not land. Unlink and re-send.`;
  const note = [payment.note?.trim(), line].filter(Boolean).join('\n');
  const { error } = await db
    .from('payments')
    .update({ status: 'failed', paid_at: null, note })
    .eq('id', payment.id);
  if (error) throw new Error(`markPaymentFailed(${payment.id}): ${error.message}`);
};

// ─── match queries ─────────────────────────────────────────────────────────────

/**
 * Fetch payments for the backfill matcher.
 *
 * Default (refresh=false): rows with no wise_transfer_id (unmatched).
 * refresh=true: every wise row — matched rows so their links can be re-checked
 * (dead links, wise_dates backfill) AND unmatched rows, so one refresh run is a
 * superset of a plain match. The matcher routes per row on wise_transfer_id.
 */
export const fetchMatchPayments = async (
  db: Db,
  opts: { refresh: boolean; payPeriodId?: string },
): Promise<MatchPayment[]> => {
  let q = db
    .from('payments')
    .select(
      'id,worker_id,pay_period_id,wise_transfer_id,status,net_php,original_net_php,payout_method,paid_at,workers(wise_recipient_id,wise_recipient_uuid,wise_recipients,first_name,middle_name,last_name),pay_periods(pay_date,period_start,period_end,state)',
    )
    .eq('payout_method', 'wise');

  if (!opts.refresh) q = q.is('wise_transfer_id', null);

  if (opts.payPeriodId) q = q.eq('pay_period_id', opts.payPeriodId);

  const { data, error } = await q;
  if (error) throw new Error(`payments (match): ${error.message}`);

  return (data ?? []).map((row) => {
    const w = row.workers;
    const pp = row.pay_periods;
    return {
      id: row.id,
      worker_id: row.worker_id,
      pay_period_id: row.pay_period_id,
      wise_transfer_id: row.wise_transfer_id,
      status: row.status,
      net_php: row.net_php,
      original_net_php: row.original_net_php,
      payout_method: row.payout_method,
      paid_at: row.paid_at ?? null,
      workers: w
        ? {
            wise_recipient_id: w.wise_recipient_id ?? null,
            wise_recipient_uuid: w.wise_recipient_uuid ?? null,
            wise_recipients: w.wise_recipients ?? null,
            first_name: w.first_name,
            middle_name: w.middle_name ?? null,
            last_name: w.last_name,
          }
        : null,
      pay_periods: pp
        ? {
            pay_date: pp.pay_date ?? null,
            period_start: pp.period_start,
            period_end: pp.period_end,
            state: pp.state,
          }
        : null,
    };
  });
};

/**
 * Every Wise transfer id already stored on a payments row.
 *
 * One transfer pays one row. The matcher indexes only what nothing has claimed
 * yet, so the transfer that paid March can't also be offered to April — 36
 * transfers currently sit on two payments each, all of them a period and its
 * neighbour. Paged: payments is already past PostgREST's 1000-row cap, and a
 * truncated claim list silently re-opens the same double-link.
 */
export const fetchClaimedTransferIds = async (db: Db): Promise<Set<string>> => {
  const rows = await selectAll<{ wise_transfer_id: string | null }>(
    (from, to) =>
      db
        .from('payments')
        .select('wise_transfer_id')
        .not('wise_transfer_id', 'is', null)
        .order('wise_transfer_id')
        .range(from, to),
    'payments (claimed transfer ids)',
  );
  return new Set(rows.map((r) => String(r.wise_transfer_id)));
};

/** One payment in a period, as the reconcile view shows it. */
export interface PeriodPaymentRow {
  id: string;
  workerName: string;
  netPhp: number;
  status: string;
  payoutMethod: string | null;
  wiseTransferId: string | null;
  paidAt: string | null;
  /** Operator's own record of why this row is linked the way it is. */
  note: string | null;
}

/**
 * Every payment in one period for the reconcile view — linked and unlinked
 * alike. The overview only carries counts, so opening a period used to show a
 * "1 unmatched" badge above an empty table until you ran a match.
 */
export const fetchPeriodPayments = async (
  db: Db,
  payPeriodId: string,
): Promise<PeriodPaymentRow[]> => {
  const { data, error } = await db
    .from('payments')
    .select(
      'id,net_php,status,payout_method,wise_transfer_id,paid_at,note,workers(first_name,middle_name,last_name)',
    )
    .eq('pay_period_id', payPeriodId);
  if (error) throw new Error(`payments (period): ${error.message}`);

  return (data ?? [])
    .map((p) => ({
      id: p.id,
      workerName: [p.workers?.first_name, p.workers?.middle_name, p.workers?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim(),
      netPhp: Number(p.net_php ?? 0),
      status: p.status,
      payoutMethod: p.payout_method,
      wiseTransferId: p.wise_transfer_id,
      paidAt: p.paid_at ?? null,
      note: p.note ?? null,
    }))
    .sort((a, b) => a.workerName.localeCompare(b.workerName));
};

/**
 * Apply the matcher's proposed patch to a payment row.
 * The patch shape is defined in src/lib/wise/types.ts (PaymentPatch).
 */
export const applyMatchPatch = async (
  db: Db,
  paymentId: string,
  patch: {
    wise_transfer_id?: string;
    wise_dates?: WiseDates;
    original_net_php?: number;
    net_php?: number;
    paid_at?: string;
    status?: string;
    wise_locked_at?: string;
  },
): Promise<void> => {
  // Build the update object using conditional spreads (exactOptionalPropertyTypes).
  const update: Database['public']['Tables']['payments']['Update'] = {};
  if ('wise_transfer_id' in patch && patch.wise_transfer_id !== undefined) {
    update.wise_transfer_id = patch.wise_transfer_id;
  }
  if ('wise_dates' in patch && patch.wise_dates !== undefined) {
    update.wise_dates = patch.wise_dates as unknown as Json;
  }
  if ('original_net_php' in patch && patch.original_net_php !== undefined) {
    update.original_net_php = patch.original_net_php;
  }
  if ('net_php' in patch && patch.net_php !== undefined) {
    update.net_php = patch.net_php;
  }
  if ('paid_at' in patch && patch.paid_at !== undefined) {
    update.paid_at = patch.paid_at;
  }
  if ('status' in patch && patch.status !== undefined) {
    update.status = patch.status as Database['public']['Enums']['payment_status'];
  }
  if ('wise_locked_at' in patch && patch.wise_locked_at !== undefined) {
    update.wise_locked_at = patch.wise_locked_at;
  }

  const { error } = await db.from('payments').update(update).eq('id', paymentId);
  if (error) throw new Error(`applyMatchPatch(${paymentId}): ${error.message}`);
};

/**
 * Detach the Wise transfer a payment holds and record why.
 *
 * Clears every field the link wrote — id, dates, lock, paid_at — and drops
 * `reconciled` back to `sent`, because "reconciled" is a claim about a transfer
 * that no longer belongs to this row. The reason is appended to `note` rather
 * than replacing it: rows carry provenance ("Historical import…") that outlives
 * any one link.
 */
export const clearPaymentLink = async (
  db: Db,
  paymentId: string,
  opts: { note: string; status: string; existingNote: string | null },
): Promise<void> => {
  const note = [opts.existingNote?.trim(), opts.note].filter(Boolean).join('\n');
  const { error } = await db
    .from('payments')
    .update({
      wise_transfer_id: null,
      wise_dates: null,
      wise_locked_at: null,
      paid_at: null,
      note,
      ...(opts.status === 'reconciled' ? { status: 'sent' } : {}),
    })
    .eq('id', paymentId);
  if (error) throw new Error(`clearPaymentLink(${paymentId}): ${error.message}`);
};

/** Append one line to a payment's note, keeping what is already there. */
export const appendPaymentNote = async (
  db: Db,
  paymentId: string,
  line: string,
  existingNote: string | null,
): Promise<void> => {
  const { error } = await db
    .from('payments')
    .update({ note: [existingNote?.trim(), line].filter(Boolean).join('\n') })
    .eq('id', paymentId);
  if (error) throw new Error(`appendPaymentNote(${paymentId}): ${error.message}`);
};

/**
 * The payment already holding this transfer, if any. One transfer pays one row —
 * the discovery path has enforced that since the 36 double-links, but the manual
 * link path only became able to break it once unlink existed.
 */
export const findPaymentByTransferId = async (
  db: Db,
  transferId: string,
  exceptPaymentId: string,
): Promise<{ id: string; workerName: string } | null> => {
  const { data, error } = await db
    .from('payments')
    .select('id,workers(first_name,last_name)')
    .eq('wise_transfer_id', transferId)
    .neq('id', exceptPaymentId)
    .limit(1);
  if (error) throw new Error(`findPaymentByTransferId: ${error.message}`);
  const row = data?.[0];
  if (!row) return null;
  return {
    id: row.id,
    workerName: [row.workers?.first_name, row.workers?.last_name].filter(Boolean).join(' ').trim(),
  };
};

// ─── draft queries ─────────────────────────────────────────────────────────────

/**
 * Fetch the payment rows needed to draft Wise transfers: id, net_php, and the
 * worker's current wise_recipient_id.
 */
export const fetchDraftPayments = async (db: Db, paymentIds: string[]): Promise<DraftPayment[]> => {
  if (paymentIds.length === 0) return [];
  const { data, error } = await db
    .from('payments')
    .select(
      'id, worker_id, net_php, wise_transfer_id, status, paid_at, workers(wise_recipient_id, wise_recipient_uuid, wise_recipients, first_name, last_name)',
    )
    .in('id', paymentIds);
  if (error) throw new Error(`payments (draft): ${error.message}`);

  return (data ?? []).map((row) => {
    const w = row.workers;
    return {
      id: row.id,
      worker_id: row.worker_id,
      net_php: row.net_php,
      wise_transfer_id: row.wise_transfer_id,
      status: row.status,
      paid_at: row.paid_at ?? null,
      workers: w
        ? {
            wise_recipient_id: w.wise_recipient_id ?? null,
            wise_recipient_uuid: w.wise_recipient_uuid ?? null,
            wise_recipients: w.wise_recipients ?? null,
            first_name: w.first_name,
            last_name: w.last_name,
          }
        : null,
    };
  });
};

/** Write the Wise transfer id (and optionally fx_rate) back to a payment row. */
export const setWiseTransferId = async (
  db: Db,
  paymentId: string,
  transferId: string,
  fxRate?: number,
): Promise<void> => {
  const update: Database['public']['Tables']['payments']['Update'] = {
    wise_transfer_id: transferId,
  };
  if (fxRate !== undefined) update.fx_rate = fxRate;
  const { error } = await db.from('payments').update(update).eq('id', paymentId);
  if (error) throw new Error(`setWiseTransferId(${paymentId}): ${error.message}`);
};

// ─── unclaimed-transfer import ─────────────────────────────────────────────────

/**
 * Every Wise recipient id saved on a contractor of this company → whose it is.
 * A transfer to any other account (rent, a vendor, a recipient nobody saved)
 * is not this app's to import.
 */
export const fetchTrackedRecipients = async (
  db: Db,
  companyId: string,
): Promise<Map<string, { workerId: string; name: string }>> => {
  const { data, error } = await db
    .from('worker_companies')
    .select(
      'worker_id, workers(first_name, last_name, wise_recipient_id, wise_recipient_uuid, wise_recipients)',
    )
    .eq('company_id', companyId);
  if (error) throw new Error(`fetchTrackedRecipients: ${error.message}`);
  const out = new Map<string, { workerId: string; name: string }>();
  for (const l of data ?? []) {
    const w = l.workers;
    if (!w) continue;
    const name = [w.first_name, w.last_name].filter(Boolean).join(' ').trim() || l.worker_id;
    for (const e of readRecipients(w))
      if (e.id != null) out.set(String(e.id), { workerId: l.worker_id, name });
  }
  return out;
};

/**
 * A payment row no transfer is linked to, on a batch that is no longer open —
 * what an unrecorded transfer may have paid. Open batches are left out: their
 * rows are still being calculated, so "this transfer paid it" cannot be true yet.
 */
export interface UnlinkedRow {
  paymentId: string;
  workerId: string;
  netPhp: number;
  periodStart: string;
  periodEnd: string;
}

export const fetchUnlinkedRows = async (
  db: Db,
  companyId: string,
  workerIds: string[],
): Promise<UnlinkedRow[]> => {
  if (workerIds.length === 0) return [];
  const { data, error } = await db
    .from('payments')
    .select('id, worker_id, net_php, pay_periods(period_start, period_end, state)')
    .eq('company_id', companyId)
    .in('worker_id', workerIds)
    .is('wise_transfer_id', null);
  if (error) throw new Error(`fetchUnlinkedRows: ${error.message}`);
  return (data ?? []).flatMap((r) =>
    r.pay_periods && r.pay_periods.state !== 'open'
      ? [
          {
            paymentId: r.id,
            workerId: r.worker_id,
            netPhp: Number(r.net_php ?? 0),
            periodStart: r.pay_periods.period_start,
            periodEnd: r.pay_periods.period_end,
          },
        ]
      : [],
  );
};

// ─── the "not recorded" inbox (wise_unrecorded_transfers, migration 53) ─────────

export interface UnrecordedRow {
  transferId: string;
  workerId: string;
  amountPhp: number;
  paidOn: string;
  reference: string | null;
  status: 'new' | 'ignored';
  foundAt: string;
  ignoreReason: string | null;
}

export const fetchUnrecorded = async (db: Db, companyId: string): Promise<UnrecordedRow[]> => {
  const { data, error } = await db
    .from('wise_unrecorded_transfers')
    .select(
      'transfer_id, worker_id, amount_php, paid_on, reference, status, found_at, ignore_reason',
    )
    .eq('company_id', companyId)
    .order('paid_on', { ascending: false });
  if (error) throw new Error(`fetchUnrecorded: ${error.message}`);
  return (data ?? []).map((r) => ({
    transferId: r.transfer_id,
    workerId: r.worker_id,
    amountPhp: Number(r.amount_php),
    paidOn: r.paid_on,
    reference: r.reference,
    status: r.status === 'ignored' ? 'ignored' : 'new',
    foundAt: r.found_at,
    ignoreReason: r.ignore_reason,
  }));
};

export const insertUnrecorded = async (
  db: Db,
  companyId: string,
  rows: {
    transferId: string;
    workerId: string;
    amountPhp: number;
    paidOn: string;
    reference: string | null;
  }[],
): Promise<void> => {
  if (rows.length === 0) return;
  // Upsert on the key: two checks racing (cron + the button) find the same transfer.
  const { error } = await db.from('wise_unrecorded_transfers').upsert(
    rows.map((r) => ({
      transfer_id: r.transferId,
      company_id: companyId,
      worker_id: r.workerId,
      amount_php: r.amountPhp,
      paid_on: r.paidOn,
      reference: r.reference,
    })),
    { onConflict: 'transfer_id', ignoreDuplicates: true },
  );
  if (error) throw new Error(`insertUnrecorded: ${error.message}`);
};

export const deleteUnrecorded = async (db: Db, transferIds: string[]): Promise<void> => {
  if (transferIds.length === 0) return;
  const { error } = await db
    .from('wise_unrecorded_transfers')
    .delete()
    .in('transfer_id', transferIds);
  if (error) throw new Error(`deleteUnrecorded: ${error.message}`);
};

/** Ignore (with who and why) or restore one finding; false when it is not there. */
export const setUnrecordedIgnored = async (
  db: Db,
  companyId: string,
  transferId: string,
  ignore: { by: string; reason: string | null } | null,
): Promise<boolean> => {
  const { data, error } = await db
    .from('wise_unrecorded_transfers')
    .update(
      ignore
        ? {
            status: 'ignored',
            ignored_at: new Date().toISOString(),
            ignored_by: ignore.by,
            ignore_reason: ignore.reason,
          }
        : { status: 'new', ignored_at: null, ignored_by: null, ignore_reason: null },
    )
    .eq('company_id', companyId)
    .eq('transfer_id', transferId)
    .select('transfer_id');
  if (error) throw new Error(`setUnrecordedIgnored: ${error.message}`);
  return (data ?? []).length > 0;
};

/** The payment a recommended link points at, with what the link needs to check. */
export const fetchPaymentForLink = async (
  db: Db,
  paymentId: string,
): Promise<{
  workerId: string;
  companyId: string;
  netPhp: number;
  wiseTransferId: string | null;
  note: string | null;
} | null> => {
  const { data, error } = await db
    .from('payments')
    .select('worker_id, company_id, net_php, wise_transfer_id, note')
    .eq('id', paymentId)
    .maybeSingle();
  if (error) throw new Error(`fetchPaymentForLink: ${error.message}`);
  return data
    ? {
        workerId: data.worker_id,
        companyId: data.company_id,
        netPhp: Number(data.net_php ?? 0),
        wiseTransferId: data.wise_transfer_id,
        note: data.note,
      }
    : null;
};
