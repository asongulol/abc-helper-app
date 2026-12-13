/**
 * Bulk-link selection on Review & Recon: payment id → the suggested transfer
 * the operator ticked for it. One transfer pays one row, so a transfer is
 * never held by two payments at once.
 */
export type LinkPicks = Record<string, string>;

interface PickableRow {
  paymentId: string;
  transferId: string | null;
  candidates: { transfer_id: string }[];
}

/** Tick or untick one suggestion; ticking takes the transfer from any other row. */
export function togglePick(picks: LinkPicks, paymentId: string, transferId: string): LinkPicks {
  const next = Object.fromEntries(Object.entries(picks).filter(([, t]) => t !== transferId));
  if (picks[paymentId] === transferId) return next;
  return { ...next, [paymentId]: transferId };
}

/**
 * "Select all": every unlinked row with exactly one suggestion. A row with
 * several is a judgement call and stays for the operator; a transfer that
 * fits two rows goes to the first only.
 */
export function pickAll(rows: PickableRow[]): LinkPicks {
  const picks: LinkPicks = {};
  const taken = new Set<string>();
  for (const r of rows) {
    const t = r.candidates[0]?.transfer_id;
    if (r.transferId || r.candidates.length !== 1 || !t || taken.has(t)) continue;
    taken.add(t);
    picks[r.paymentId] = t;
  }
  return picks;
}
