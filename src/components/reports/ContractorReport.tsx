'use client';

/**
 * Reports block 6 — Custom contractor report. The admin ticks which profile
 * details to include (hire date, rates, benefits, pay methods, contacts, …),
 * narrows by status or contractor, previews the table and downloads it as CSV.
 * The catalog of details lives in src/lib/reports/contractor-report.ts.
 */

import { useState } from 'react';
import { ContractorPicker } from '@/components/ui';
import type { RosterWorker } from '@/db/queries/workers';
import { fullName } from '@/lib/names';
import type { RateRow } from '@/lib/pay/rates';
import {
  contractorReportCsv,
  contractorReportRows,
  DEFAULT_REPORT_FIELDS,
  REPORT_FIELDS,
} from '@/lib/reports/contractor-report';
import { downloadCsv } from '@/lib/reports/csv';

const STATUSES = ['active', 'inactive', 'ended'] as const;
const GROUPS = [...new Set(REPORT_FIELDS.map((f) => f.group))];
const CAPTION = { fontSize: 10, color: 'var(--muted)', display: 'block', marginBottom: 2 } as const;

interface Props {
  roster: RosterWorker[];
  rates: RateRow[];
  today: string;
}

export const ContractorReport = ({ roster, rates, today }: Props) => {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(DEFAULT_REPORT_FIELDS));
  const [statuses, setStatuses] = useState<Set<string>>(() => new Set(['active']));
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const [sortBy, setSortBy] = useState<'name' | 'hire'>('name');

  const toggle = (
    set: Set<string>,
    setter: (n: Set<string>) => void,
    keys: string[],
    on: boolean,
  ) => {
    const n = new Set(set);
    for (const k of keys) {
      if (on) n.add(k);
      else n.delete(k);
    }
    setter(n);
  };

  const inStatus = roster.filter((w) => statuses.has(w.linkStatus));
  const options = inStatus
    .map((w) => ({ id: w.workerId, name: fullName(w) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const workers = inStatus
    .filter((w) => sel.size === 0 || sel.has(w.workerId))
    .sort((a, b) =>
      sortBy === 'hire'
        ? // No hire date sorts last.
          (a.hireDate ?? '9999').localeCompare(b.hireDate ?? '9999')
        : fullName(a).localeCompare(fullName(b)),
    );

  const table = contractorReportRows(workers, picked, { rates, today });

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Custom contractor report</h2>
          <p className="sub">
            Pick the profile details to include, then download. Rates and benefits are as of today;
            a part-time contract carries no standing benefits.
          </p>
        </div>
        <button
          type="button"
          className="btn ghost sm"
          disabled={!workers.length || picked.size === 0}
          onClick={() => downloadCsv(`contractor_report_${today}.csv`, contractorReportCsv(table))}
        >
          Download CSV ({workers.length})
        </button>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 12,
          alignItems: 'flex-end',
          flexWrap: 'wrap',
          margin: '8px 0',
        }}
      >
        <div>
          <span style={CAPTION}>Status</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {STATUSES.map((st) => (
              <button
                key={st}
                type="button"
                aria-pressed={statuses.has(st)}
                className={`btn sm ${statuses.has(st) ? '' : 'ghost'}`}
                onClick={() => toggle(statuses, setStatuses, [st], !statuses.has(st))}
              >
                {st}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span style={CAPTION}>Contractors</span>
          <ContractorPicker
            options={options}
            value={sel}
            onChange={setSel}
            placeholder="Everyone"
          />
        </div>
        <div>
          <label htmlFor="rpt-custom-sort" style={CAPTION}>
            Sort by
          </label>
          <select
            id="rpt-custom-sort"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'name' | 'hire')}
          >
            <option value="name">Name</option>
            <option value="hire">Date of hire</option>
          </select>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0 12px' }}>
        {GROUPS.map((g) => {
          const keys = REPORT_FIELDS.filter((f) => f.group === g).map((f) => f.key);
          const allOn = keys.every((k) => picked.has(k));
          return (
            <fieldset
              key={g}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: '4px 10px 8px',
                margin: 0,
              }}
            >
              <legend style={{ fontSize: 11, color: 'var(--muted)', padding: '0 4px' }}>
                {g}{' '}
                <button
                  type="button"
                  className="btn link sm"
                  onClick={() => toggle(picked, setPicked, keys, !allOn)}
                >
                  {allOn ? 'none' : 'all'}
                </button>
              </legend>
              {REPORT_FIELDS.filter((f) => f.group === g).map((f) => (
                <label key={f.key} style={{ display: 'block', fontSize: 12, whiteSpace: 'nowrap' }}>
                  <input
                    type="checkbox"
                    checked={picked.has(f.key)}
                    onChange={(e) => toggle(picked, setPicked, [f.key], e.target.checked)}
                  />{' '}
                  {f.label}
                </label>
              ))}
            </fieldset>
          );
        })}
      </div>

      {workers.length === 0 ? (
        <div className="empty">No contractors match this status / selection.</div>
      ) : picked.size === 0 ? (
        <div className="empty">Tick at least one detail above.</div>
      ) : (
        <div className="table-scroll">
          <table aria-label="Custom contractor report">
            <thead>
              <tr>
                {table.header.map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r, i) => (
                <tr key={workers[i]?.linkId}>
                  {r.map((cell, c) =>
                    c === 0 ? (
                      <td key={table.header[c]} className="card-title">
                        <b>{cell}</b>
                      </td>
                    ) : (
                      <td key={table.header[c]} data-label={table.header[c]}>
                        {cell || '—'}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
