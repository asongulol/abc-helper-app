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
              r.error === 'wisetag_unsupported'
                ? 'is paid to a Wise account, which the API cannot draft — send it by hand in Wise'
                : r.error.slice(0, 200)
            }`,
          ],
    )
    .join('; ');
