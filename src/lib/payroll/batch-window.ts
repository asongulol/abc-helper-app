/**
 * Which saved batch, if any, covers a period window.
 *
 * Exists so the server and the client agree. `/payroll` now ships the draft rows
 * with the HTML: the page resolves a batch, fetches its payments, and the shell
 * shows them without a round trip — but only while both sides pick the SAME
 * batch for the same window. Two hand-written `.find(...)` calls in two files
 * would hold that invariant by coincidence; this holds it by construction.
 *
 * Matches the stored window verbatim rather than re-deriving it. Off-cycle
 * batches are stored with start === end and would not survive a trip through
 * periodFor().
 *
 * A benefit run (bonus / 13th / HA) can share its day with the sessions batch
 * and with other runs, so the window alone no longer names one batch — the run
 * type does the rest. Omitted on either side, it means 'standard'.
 */
export const batchForWindow = <
  T extends { periodStart: string; periodEnd: string; runType?: string | undefined },
>(
  batches: readonly T[],
  start: string,
  end: string,
  runType = 'standard',
): T | null =>
  batches.find(
    (b) => b.periodStart === start && b.periodEnd === end && (b.runType ?? 'standard') === runType,
  ) ?? null;

/** What an off-cycle batch is called in a list or a heading, by run type. */
export const OFF_CYCLE_LABEL: Record<string, string> = {
  standard: '⏱ Off-period batch',
  bonus: '🎁 Bonus run',
  thirteenth: '🎁 13th-month run',
  ha: '🩺 Health allowance run',
};
