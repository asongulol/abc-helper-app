'use client';

/**
 * Reports block 6 — Report builder. Four steps, top to bottom:
 *   1. Start from a suggested report (or one saved earlier)
 *   2. Who and when — status, contractors, a year/month/day window
 *   3. Details to include — grouped checkboxes over the whole profile
 *   4. Preview, then name + save it, view it as a PDF, or download CSV
 * The catalog, suggested reports and window logic live in
 * src/lib/reports/contractor-report.ts; this file is state and markup.
 */

import { useState, useTransition } from 'react';
import { ContractorPicker, Modal } from '@/components/ui';
import type { RosterWorker } from '@/db/queries/workers';
import { fullName } from '@/lib/names';
import type { RateRow } from '@/lib/pay/rates';
import {
  type ContractorExtras,
  contractorReportCsv,
  contractorReportRows,
  MATCH_LABELS,
  type Match,
  matchesWindow,
  payTotals,
  REPORT_FIELDS,
  type SavedReport,
  SUGGESTED_REPORTS,
  type SuggestedReport,
} from '@/lib/reports/contractor-report';
import { downloadCsv } from '@/lib/reports/csv';
import { contractorReportPdf } from '@/lib/reports/pdf';
import { deleteSavedReport, saveReport } from '@/server/actions/reports';
import type { SummaryWorkerRow } from '@/server/actions/reports-detail';

const STATUSES = ['active', 'inactive', 'ended'] as const;
const FIELD_GROUPS = [...new Set(REPORT_FIELDS.map((f) => f.group))];
const SUGGESTED_GROUPS = [...new Set(SUGGESTED_REPORTS.map((r) => r.group))];
const MONTHS = Array.from({ length: 12 }, (_, i) => ({
  n: String(i + 1).padStart(2, '0'),
  label: new Date(2000, i, 1).toLocaleString('en', { month: 'short' }),
}));
const OVERVIEW = SUGGESTED_REPORTS[0] as SuggestedReport;

const CAPTION = { fontSize: 10, color: 'var(--muted)', display: 'block', marginBottom: 2 } as const;
const STEP = {
  margin: '14px 0 6px',
  fontSize: 12,
  textTransform: 'uppercase',
  letterSpacing: '.05em',
  color: 'var(--muted)',
} as const;
const ROW = { display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' } as const;
const BOX = {
  border: '1px solid var(--border)',
  borderRadius: 8,
  padding: '4px 10px 8px',
  margin: 0,
} as const;

const flip = (set: Set<string>, keys: string[], on: boolean): Set<string> => {
  const n = new Set(set);
  for (const k of keys) {
    if (on) n.add(k);
    else n.delete(k);
  }
  return n;
};

const DAYS = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'));

interface Props {
  companyId: string;
  savedReports: SavedReport[];
  roster: RosterWorker[];
  rates: RateRow[];
  extras: Record<string, ContractorExtras>;
  summary: SummaryWorkerRow[];
  today: string;
}

export const ContractorReport = ({
  companyId,
  savedReports,
  roster,
  rates,
  extras,
  summary,
  today,
}: Props) => {
  const [name, setName] = useState(OVERVIEW.name);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(OVERVIEW.fields));
  const [statuses, setStatuses] = useState<Set<string>>(() => new Set(['active']));
  const [sel, setSel] = useState<Set<string>>(() => new Set());
  const [sortBy, setSortBy] = useState<'name' | 'hire'>('name');
  const [match, setMatch] = useState<Match>('hire');
  const [years, setYears] = useState<Set<string>>(() => new Set());
  const [months, setMonths] = useState<Set<string>>(() => new Set());
  const [day, setDay] = useState('');
  const [saved, setSaved] = useState(savedReports);
  const [saveError, setSaveError] = useState('');
  const [saving, startSave] = useTransition();
  /** Blob URL of the PDF on screen; null when the viewer is closed. */
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfBusy, startPdf] = useTransition();

  /** Run a save/delete action and take the company's saved reports as they now stand. */
  const change = (run: () => ReturnType<typeof saveReport>) =>
    startSave(async () => {
      const res = await run();
      setSaveError(res.ok ? '' : res.error);
      if (res.ok) setSaved(res.data.saved);
    });

  const applySuggested = (r: SuggestedReport) => {
    setName(r.name);
    setPicked(new Set(r.fields));
    setStatuses(new Set(r.statuses ?? ['active']));
    setMatch(r.match ?? 'hire');
    setSortBy(r.sort ?? 'name');
  };
  const applySaved = (r: SavedReport) => {
    setName(r.name);
    setPicked(new Set(r.fields));
    setStatuses(new Set(r.statuses));
    setMatch(r.match);
    setSortBy(r.sort);
    setYears(new Set(r.years));
    setMonths(new Set(r.months));
    setDay(r.day);
  };
  const title = name.trim() || 'Contractor report';
  const save = () =>
    change(() =>
      saveReport(companyId, {
        name: title,
        fields: [...picked],
        statuses: [...statuses],
        match,
        sort: sortBy,
        years: [...years],
        months: [...months],
        day,
      }),
    );

  const win = { years, months, day };
  const ctx = { rates, today, extras, pay: payTotals(summary, win) };

  const inStatus = roster.filter((w) => statuses.has(w.linkStatus));
  const options = inStatus
    .map((w) => ({ id: w.workerId, name: fullName(w) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const workers = inStatus
    .filter((w) => sel.size === 0 || sel.has(w.workerId))
    .filter((w) => matchesWindow(w, match, win, ctx))
    .sort((a, b) =>
      sortBy === 'hire'
        ? // No hire date sorts last.
          (a.hireDate ?? '9999').localeCompare(b.hireDate ?? '9999')
        : fullName(a).localeCompare(fullName(b)),
    );

  const yearsAvail = [
    ...new Set(
      [
        today,
        ...roster.flatMap((w) => [w.hireDate, extras[w.workerId]?.endedOn]),
        ...summary.flatMap((g) => g.statements.map((st) => st.start)),
      ]
        .map((d) => (d ?? '').slice(0, 4))
        .filter(Boolean),
    ),
  ]
    .sort()
    .reverse();

  const table = contractorReportRows(workers, picked, ctx);
  const windowText =
    years.size || months.size || day
      ? `${MATCH_LABELS[match]} ${[
          [...years].sort().join(', '),
          MONTHS.filter((m) => months.has(m.n))
            .map((m) => m.label)
            .join(', '),
          day && `day ${Number(day)}`,
        ]
          .filter(Boolean)
          .join(' · ')}`
      : 'All dates';
  const subtitle = `${workers.length} contractor${workers.length === 1 ? '' : 's'} · Status: ${[...statuses].join(', ') || 'none'} · ${windowText} · As of ${today}`;
  const ready = workers.length > 0 && picked.size > 0;
  const fileStem = title.toLowerCase().replace(/[^a-z0-9]+/g, '_');

  const openPdf = () =>
    startPdf(async () => {
      try {
        setPdfUrl(URL.createObjectURL(await contractorReportPdf(title, subtitle, table)));
        setSaveError('');
      } catch {
        setSaveError('Could not build the PDF. Try again, or download the CSV instead.');
      }
    });
  const closePdf = () => {
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    setPdfUrl(null);
  };

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Report builder</h2>
          <p className="sub">
            Start from a suggested report or build your own: choose who, when and which details,
            then save it, view it as a PDF or download it. Rates and benefits are as of today; a
            part-time contract carries no standing benefits.
          </p>
        </div>
      </div>

      <h3 style={STEP}>1 · Start from</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {SUGGESTED_GROUPS.map((g) => (
          <fieldset key={g} style={BOX}>
            <legend style={{ fontSize: 11, color: 'var(--muted)', padding: '0 4px' }}>{g}</legend>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxWidth: 340 }}>
              {SUGGESTED_REPORTS.filter((r) => r.group === g).map((r) => (
                <button
                  key={r.key}
                  type="button"
                  title={r.hint}
                  aria-pressed={name === r.name}
                  className={`btn sm ${name === r.name ? '' : 'ghost'}`}
                  onClick={() => applySuggested(r)}
                >
                  {r.name}
                </button>
              ))}
            </div>
          </fieldset>
        ))}
        <fieldset style={BOX}>
          <legend style={{ fontSize: 11, color: 'var(--muted)', padding: '0 4px' }}>
            Saved reports
          </legend>
          {saved.length === 0 ? (
            <span className="muted" style={{ fontSize: 12 }}>
              None yet — name a report below and save it.
            </span>
          ) : (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxWidth: 340 }}>
              {saved.map((r) => (
                <span key={r.name} style={{ display: 'inline-flex' }}>
                  <button
                    type="button"
                    aria-pressed={name === r.name}
                    className={`btn sm ${name === r.name ? '' : 'ghost'}`}
                    onClick={() => applySaved(r)}
                  >
                    {r.name}
                  </button>
                  <button
                    type="button"
                    className="btn link sm"
                    aria-label={`Delete saved report ${r.name}`}
                    title="Delete"
                    onClick={() => {
                      if (window.confirm(`Delete the saved report “${r.name}”?`))
                        change(() => deleteSavedReport(companyId, r.name));
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </fieldset>
      </div>

      <h3 style={STEP}>2 · Who and when</h3>
      <div style={ROW}>
        <div>
          <span style={CAPTION}>Status</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {STATUSES.map((st) => (
              <button
                key={st}
                type="button"
                aria-pressed={statuses.has(st)}
                className={`btn sm ${statuses.has(st) ? '' : 'ghost'}`}
                onClick={() => setStatuses(flip(statuses, [st], !statuses.has(st)))}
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
          <label htmlFor="rpt-build-sort" style={CAPTION}>
            Sort by
          </label>
          <select
            id="rpt-build-sort"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'name' | 'hire')}
          >
            <option value="name">Name</option>
            <option value="hire">Date of hire</option>
          </select>
        </div>
      </div>
      <div style={{ ...ROW, marginTop: 8 }}>
        <div>
          <label htmlFor="rpt-build-match" style={CAPTION}>
            Year / month applies to
          </label>
          <select
            id="rpt-build-match"
            value={match}
            onChange={(e) => setMatch(e.target.value as Match)}
          >
            {(Object.keys(MATCH_LABELS) as Match[]).map((m) => (
              <option key={m} value={m}>
                {MATCH_LABELS[m]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <span style={CAPTION}>Year</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn sm ${years.size === 0 ? '' : 'ghost'}`}
              onClick={() => setYears(new Set())}
            >
              All
            </button>
            {yearsAvail.map((y) => (
              <button
                key={y}
                type="button"
                aria-pressed={years.has(y)}
                className={`btn sm ${years.has(y) ? '' : 'ghost'}`}
                onClick={() => setYears(flip(years, [y], !years.has(y)))}
              >
                {y}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span style={CAPTION}>Month</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn sm ${months.size === 0 ? '' : 'ghost'}`}
              onClick={() => setMonths(new Set())}
            >
              All
            </button>
            {MONTHS.map((m) => (
              <button
                key={m.n}
                type="button"
                aria-pressed={months.has(m.n)}
                className={`btn sm ${months.has(m.n) ? '' : 'ghost'}`}
                onClick={() => setMonths(flip(months, [m.n], !months.has(m.n)))}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label htmlFor="rpt-build-day" style={CAPTION}>
            Day
          </label>
          <select id="rpt-build-day" value={day} onChange={(e) => setDay(e.target.value)}>
            <option value="">Any</option>
            {DAYS.map((d) => (
              <option key={d} value={d}>
                {Number(d)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="sub" style={{ marginTop: 6 }}>
        The year, month and day pick which contractors appear, and are also the window for the pay
        totals columns. Birthdays and anniversaries ignore the year, so a month and day finds them.
      </p>

      <h3 style={STEP}>3 · Details to include ({picked.size})</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {FIELD_GROUPS.map((g) => {
          const fields = REPORT_FIELDS.filter((f) => f.group === g);
          const keys = fields.map((f) => f.key);
          const allOn = keys.every((k) => picked.has(k));
          return (
            <fieldset key={g} style={BOX}>
              <legend style={{ fontSize: 11, color: 'var(--muted)', padding: '0 4px' }}>
                {g}{' '}
                <button
                  type="button"
                  className="btn link sm"
                  onClick={() => setPicked(flip(picked, keys, !allOn))}
                >
                  {allOn ? 'none' : 'all'}
                </button>
              </legend>
              {fields.map((f) => (
                <label key={f.key} style={{ display: 'block', fontSize: 12, whiteSpace: 'nowrap' }}>
                  <input
                    type="checkbox"
                    checked={picked.has(f.key)}
                    onChange={(e) => setPicked(flip(picked, [f.key], e.target.checked))}
                  />{' '}
                  {f.label}
                </label>
              ))}
            </fieldset>
          );
        })}
      </div>

      <h3 style={STEP}>4 · Preview and output</h3>
      <div style={{ ...ROW, marginBottom: 8 }}>
        <div>
          <label htmlFor="rpt-build-name" style={CAPTION}>
            Report name
          </label>
          <input
            id="rpt-build-name"
            type="text"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            style={{ minWidth: 220 }}
          />
        </div>
        <button
          type="button"
          className="btn sm"
          disabled={picked.size === 0 || saving}
          onClick={save}
        >
          {saved.some((r) => r.name === title) ? 'Update saved report' : 'Save report'}
        </button>
        <button
          type="button"
          className="btn ghost sm"
          disabled={!ready || pdfBusy}
          onClick={openPdf}
        >
          {pdfBusy ? 'Building PDF…' : 'View as PDF'}
        </button>
        <button
          type="button"
          className="btn ghost sm"
          disabled={!ready}
          onClick={() => downloadCsv(`${fileStem}_${today}.csv`, contractorReportCsv(table))}
        >
          Download CSV
        </button>
        <span className="muted" style={{ fontSize: 12 }}>
          {subtitle}
        </span>
      </div>

      {saveError && (
        <p className="sub" role="alert" style={{ color: 'var(--bad)' }}>
          {saveError}
        </p>
      )}

      {workers.length === 0 ? (
        <div className="empty">No contractors match this status, selection and date filter.</div>
      ) : picked.size === 0 ? (
        <div className="empty">Tick at least one detail in step 3.</div>
      ) : (
        <div className="table-scroll">
          <table aria-label={title}>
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

      {pdfUrl && (
        <Modal title={title} onClose={closePdf} maxWidth={1200}>
          <iframe
            title={`${title} — PDF`}
            src={pdfUrl}
            style={{
              width: '100%',
              height: '70vh',
              border: '1px solid var(--border)',
              borderRadius: 8,
            }}
          />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
            <button type="button" className="btn ghost sm" onClick={closePdf}>
              Close
            </button>
            <a className="btn sm" href={pdfUrl} download={`${fileStem}_${today}.pdf`}>
              Download PDF
            </a>
          </div>
        </Modal>
      )}
    </div>
  );
};
