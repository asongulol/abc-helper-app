/**
 * Classify a draft-transfer-create failure (legacy parity, wise-payouts/index.ts).
 *
 * Wise returns 422/403 when the "recipient" is actually a Wisetag/balance
 * contact that isn't bank-fundable (the Lea-style case). Surface that as the
 * actionable `wisetag_unsupported` reason instead of an opaque status dump; any
 * other error keeps its raw text (prefixed). The error string is whatever
 * wiseRequest throws: "Wise API POST /v1/transfers → <status>: <body>".
 *
 * ponytail: regex mirrors the legacy classifier; draft-time only (no money
 * moves), so a false positive merely relabels an already-failed draft.
 */
export function classifyDraftError(prefix: string, e: unknown): string {
  const s = String(e);
  const isRecipientReject =
    /→ (?:422|403):/.test(s) && /target.?account|recipient|not.*(?:bank|active)|balance/i.test(s);
  return isRecipientReject ? 'wisetag_unsupported' : prefix + s;
}

export const WISE_ACCOUNT_REASON =
  'is paid to a Wise account, which the API cannot draft — send it by hand in Wise';

/**
 * Why an API draft cannot land for a contractor, read from the Wise pre-check
 * of their saved recipients — null when at least one can take it. Only entries
 * with a numeric id are draft candidates (see draftCandidates).
 *
 * ponytail: treats EVERY Wise-account contact as undraftable. Wise rejects them
 * "usually", not provably always; one that would have drafted is merely left to
 * its run's own pay list, where the draft is still attempted.
 */
export const draftBlocker = (
  checks: readonly {
    id: number | null;
    status: string;
    wiseAccount: boolean;
    detail: string;
  }[],
): string | null => {
  const tryable = checks.filter((c) => c.id != null);
  if (tryable.some((c) => c.status === 'ok' && !c.wiseAccount)) return null;
  const first = tryable[0];
  if (!first) return 'has no Wise recipient ID saved';
  return first.wiseAccount ? WISE_ACCOUNT_REASON : first.detail;
};

/**
 * "Name: why" for each failed row of a draft batch — the toast said only
 * "2 failed", leaving the owner to hunt for who and why (2026-12-10).
 */
export const failedDraftLines = (
  results: readonly { paymentId: string; error?: string }[],
  nameOf: (paymentId: string) => string | undefined,
): string =>
  results
    .flatMap((r) =>
      r.error == null
        ? []
        : [
            `${nameOf(r.paymentId) ?? r.paymentId}: ${
              r.error === 'wisetag_unsupported' ? WISE_ACCOUNT_REASON : r.error.slice(0, 200)
            }`,
          ],
    )
    .join('; ');
