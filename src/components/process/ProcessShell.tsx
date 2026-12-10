/**
 * ProcessShell — the legacy "Process payroll" view (index.html ~9616).
 *
 * Renders the heading + intro, then either:
 *  - a LIST of locked-but-not-yet-paid batches ("ready to pay"), or
 *  - the empty state + "Waiting upstream" banner when none are ready.
 *
 * This is the Process & Pay tab's first render — the per-period pay detail
 * (Summary / Wise drafts / mark paid) lives behind "Open & pay" in Calculate.
 */

import Link from 'next/link';
import { OFF_CYCLE_LABEL } from '@/lib/payroll/batch-window';

export interface ReadyPeriod {
  id: string;
  periodStart: string;
  periodEnd: string;
  payDate: string | null;
  kind?: 'regular' | 'off_cycle';
  runType?: string;
}

export interface DraftRef {
  start: string;
  end: string;
}

interface ProcessShellProps {
  /** Locked, not-yet-paid batches (legacy `ready`). */
  ready: ReadyPeriod[];
  /** Already-paid batches, newest first — their pay list stays reachable (change Via, re-check Wise). */
  paid: ReadyPeriod[];
  /** Open periods with calculated drafts, not yet locked (legacy `prep.drafts`). */
  drafts: DraftRef[];
  /** Pending time entries in Time & Approval (legacy `prep.pending`). */
  pending: number;
}

export const ProcessShell = ({ ready, paid, drafts, pending }: ProcessShellProps) => (
  <div>
    <div className="card">
      <h2>Process payroll</h2>
      <p className="sub">
        After a period is locked, pay people here. <b>Open &amp; pay</b> a locked period to download
        the Wise import file, a payment file for non-Wise contractors, and mark people paid.{' '}
        <b>Contractors are paid in PHP.</b>
      </p>

      {ready.length === 0 ? (
        <div className="empty" style={{ textAlign: 'left' }}>
          <p style={{ margin: '0 0 8px' }}>
            <b>No payrolls ready to process and pay.</b> Go to {/* */}
            <b>Time &amp; Approval</b> to import time, or review approved batches in the {/* */}
            <b>Calculate</b> tab.
          </p>
          {(pending > 0 || drafts.length > 0) && (
            <div
              className="banner"
              style={{
                background: '#eff6ff',
                borderColor: '#bfdbfe',
                color: '#1e3a8a',
                display: 'flex',
                gap: 10,
                flexWrap: 'wrap',
                alignItems: 'center',
              }}
            >
              <span>
                Waiting upstream:
                {drafts.length > 0 && (
                  <>
                    {' '}
                    <b>{drafts.length}</b> calculated draft(s) not yet locked{' '}
                    {`(${drafts
                      .slice(0, 3)
                      .map((d) => `${d.start}→${d.end}`)
                      .join(', ')}${drafts.length > 3 ? ', …' : ''})`}
                  </>
                )}
                {drafts.length > 0 && pending > 0 && ' · '}
                {pending > 0 && (
                  <>
                    {' '}
                    <b>{pending}</b> pending time entr(ies) in Time &amp; Approval
                  </>
                )}
                .
              </span>
              {drafts.length > 0 && (
                <Link className="btn sm" href={`/payroll?period=${drafts[0]?.start}`}>
                  Go to Calculate
                </Link>
              )}
              {pending > 0 && (
                <Link className="btn ghost sm" href="/time">
                  Go to Time &amp; Approval
                </Link>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="table-scroll" style={{ marginTop: 4 }}>
          <table aria-label="Payrolls ready to pay">
            <thead>
              <tr>
                <th scope="col">Pay period</th>
                <th scope="col">Pay date</th>
                <th scope="col">Status</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {ready.map((p) => (
                <tr key={p.id}>
                  <td className="card-title">
                    <b>
                      {p.kind === 'off_cycle'
                        ? OFF_CYCLE_LABEL[p.runType ?? 'standard']
                        : `${p.periodStart} → ${p.periodEnd}`}
                    </b>
                  </td>
                  <td data-label="Pay date">{p.payDate || '—'}</td>
                  <td data-label="Status">
                    <span className="pill" style={{ background: '#eef2ff', color: '#3730a3' }}>
                      locked · ready to pay
                    </span>
                  </td>
                  <td className="card-action" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <Link className="btn sm" href={`/process?period=${p.id}`}>
                      Open &amp; pay
                    </Link>{' '}
                    <Link
                      className="btn ghost sm"
                      // An off-cycle batch's date resolves to the regular half-month
                      // it falls in — name the batch itself.
                      href={
                        p.kind === 'off_cycle'
                          ? `/payroll?batch=${p.id}&unlock=1`
                          : `/payroll?period=${p.periodStart}&unlock=1`
                      }
                      title="Flip back to a draft and return to Calculate for editing. Requires a reason."
                    >
                      Unlock
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* Several locked runs → the SAME pay screen a single run gets, over all of them. */}
          {ready.length > 1 && (
            <p style={{ margin: '12px 0 0' }}>
              <Link
                className="btn sm"
                href={`/process?periods=${ready.map((p) => p.id).join(',')}`}
              >
                Pay all {ready.length} runs together
              </Link>{' '}
              <span className="muted">
                One pay list and one Wise file to fund, instead of {ready.length}.
              </span>
            </p>
          )}
        </div>
      )}
    </div>

    {paid.length > 0 && (
      <div className="card">
        {/* ponytail: native <details>; a filter/search if the list grows unwieldy. */}
        <details>
          <summary style={{ cursor: 'pointer' }}>
            <b>Paid batches</b> <span className="muted">({paid.length})</span> — open one to change
            how a row was paid or re-check Wise
          </summary>
          <div className="table-scroll" style={{ marginTop: 8 }}>
            <table aria-label="Paid batches">
              <thead>
                <tr>
                  <th scope="col">Pay period</th>
                  <th scope="col">Pay date</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {paid.map((p) => (
                  <tr key={p.id}>
                    <td className="card-title">
                      <b>
                        {p.kind === 'off_cycle'
                          ? OFF_CYCLE_LABEL[p.runType ?? 'standard']
                          : `${p.periodStart} → ${p.periodEnd}`}
                      </b>
                    </td>
                    <td data-label="Pay date">{p.payDate || '—'}</td>
                    <td className="card-action" style={{ textAlign: 'right' }}>
                      <Link className="btn ghost sm" href={`/process?period=${p.id}`}>
                        Open pay list
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </div>
    )}
  </div>
);
