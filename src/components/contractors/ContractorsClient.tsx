'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { AnnouncementsCard } from '@/components/config/AnnouncementsCard';
import type { SortableColumn } from '@/components/ui';
import {
  Badge,
  ConfirmDangerModal,
  EmptyState,
  Modal,
  SortableTable,
  useToast,
} from '@/components/ui';
import type { AnnouncementRow } from '@/db/queries/config';
import type { RosterWorker } from '@/db/queries/workers';
import { clientAlias } from '@/lib/clients';
import { fullName } from '@/lib/names';
import { isPartTime } from '@/lib/pay/expected-hours';
import type { RateRow } from '@/lib/pay/rates';
import { payoutMethodLabel } from '@/lib/payroll/status-pills';
import { setContractorLinkStatus, terminateContractor } from '@/server/actions/contractors';
import { deleteContractor } from '@/server/actions/portal-admin';

// Modal/wizard chunks load on first open (rendered only behind state flags),
// not eagerly with the contractors list.
const AddContractorWizard = dynamic(
  () => import('./AddContractorWizard').then((m) => m.AddContractorWizard),
  { ssr: false },
);
const BulkImportModal = dynamic(() => import('./BulkImportModal').then((m) => m.BulkImportModal), {
  ssr: false,
});
const PullWiseRecipientsModal = dynamic(
  () => import('./PullWiseRecipientsModal').then((m) => m.PullWiseRecipientsModal),
  { ssr: false },
);
const EndEngagementModal = dynamic(
  () => import('./EndEngagementModal').then((m) => m.EndEngagementModal),
  { ssr: false },
);

type Props = {
  companyId: string;
  roster: RosterWorker[];
  allRates: RateRow[];
  today: string;
  isOwner: boolean;
  countersigners: { userId: string; name: string }[];
  clientsByWorker: Record<string, string[]>;
  companies: { id: string; name: string }[];
  announcements: AnnouncementRow[];
  /** Short-lived signed avatar URLs by workerId; absent → initials fallback. */
  photoUrlByWorker: Record<string, string>;
  /** workerId → sent_at of a contract version out for signature (the roster badge). */
  awaitingSignature: Record<string, string>;
};

type RowShape = RosterWorker & {
  _name: string;
  /** `inactive` = between assignments, still willing; `ended` = terminated. */
  _statusLabel: 'active' | 'inactive' | 'ended';
};

/** The contract benefits a contractor is entitled to — the roster column + filter. */
const BENEFITS: ReadonlyArray<{
  key: string;
  label: string;
  short: (w: RosterWorker) => string;
  has: (w: RosterWorker) => boolean;
  paidOn?: (w: RosterWorker) => string | null;
}> = [
  {
    key: '13th',
    label: '13th month',
    short: () => '13th',
    has: (w) => w.thirteenthMonthEligible && !isPartTime(w.contract),
    paidOn: (w) => w.thirteenthMonthPaidOn,
  },
  {
    key: 'ha',
    label: 'Health allowance',
    short: () => 'HA',
    has: (w) => w.healthAllowanceEligible && !isPartTime(w.contract),
    paidOn: (w) => w.healthAllowancePaidOn,
  },
  {
    key: 'holiday',
    label: 'Holiday pay',
    short: () => 'Holiday',
    has: (w) => w.holidayPayEligible,
  },
  {
    key: 'pto',
    label: 'PTO',
    short: (w) => `PTO ${w.ptoDaysPerYear}d`,
    has: (w) => w.ptoDaysPerYear > 0 && !isPartTime(w.contract),
  },
];

/** Avatar fallback when no photo: initials of the first two words of the name. */
function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      // [...w][0] takes the first CODE POINT, not the first UTF-16 unit — an
      // emoji name ("Beny 😀") otherwise yields a lone surrogate that renders a
      // broken glyph and trips a hydration mismatch (#024).
      .map((w) => [...w][0]?.toUpperCase() ?? '')
      .join('') || '?'
  );
}

export function ContractorsClient({
  companyId,
  roster,
  isOwner,
  countersigners,
  clientsByWorker,
  companies,
  announcements,
  photoUrlByWorker,
  awaitingSignature,
  today,
}: Props) {
  const { notify } = useToast();
  const router = useRouter();

  const [rows, setRows] = useState<RowShape[]>(() => buildRows(roster));
  const [showInactive, setShowInactive] = useState(false);
  const [benefit, setBenefit] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [showPullWise, setShowPullWise] = useState(false);
  const [showAnnounce, setShowAnnounce] = useState(false);
  const [terminateTarget, setTerminateTarget] = useState<RosterWorker | null>(null);
  const [reactivateTarget, setReactivateTarget] = useState<RosterWorker | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RosterWorker | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [isPending, startTransition] = useTransition();

  // Re-sync from the server roster when it revalidates (profile save in the
  // route modal/page calls router.refresh(); add/delete also refresh). Local
  // optimistic edits (status toggles) survive until the next server fetch.
  useEffect(() => {
    setRows(buildRows(roster));
  }, [roster]);

  const profileHref = (workerId: string) => `/contractors/${workerId}`;

  // A departed contractor with a rehire contract out for signature stays visible:
  // the badge below is the only place the wait shows.
  const benefitFilter = BENEFITS.find((b) => b.key === benefit);
  const visibleRows = (
    showInactive
      ? rows
      : rows.filter((r) => r._statusLabel === 'active' || r.workerId in awaitingSignature)
  ).filter((r) => !benefitFilter || benefitFilter.has(r));
  const inactiveCount = rows.filter((r) => r._statusLabel !== 'active').length;

  function refreshRow(updated: RosterWorker) {
    setRows((prev) =>
      prev.map((r) => {
        if (r.workerId !== updated.workerId) return r;
        const shaped: RowShape = {
          ...updated,
          _name: fullName(updated),
          _statusLabel: statusLabel(updated),
        };
        return shaped;
      }),
    );
  }

  function handleTerminate(worker: RosterWorker) {
    setTerminateTarget(worker);
  }

  function runTerminate(worker: RosterWorker, lastDay: string, reason: string) {
    const id = worker.workerId;
    setBusyIds((s) => new Set([...s, id]));
    startTransition(async () => {
      const result = await terminateContractor({
        workerId: id,
        lastDay,
        ...(reason ? { reason } : {}),
      });
      setBusyIds((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
      if (!result.ok) {
        notify(result.error, { type: 'error' });
        return;
      }
      notify('Contractor terminated.', { type: 'success' });
      refreshRow({ ...worker, workerStatus: 'ended', linkStatus: 'ended' });
    });
  }

  function handleReactivate(worker: RosterWorker) {
    setReactivateTarget(worker);
  }

  /** The only direction this row action still goes — ending an engagement is
   *  Terminate / End assignment, which need a last day this has nowhere to put. */
  function runReactivate(worker: RosterWorker) {
    const id = worker.workerId;
    setBusyIds((s) => new Set([...s, id]));
    startTransition(async () => {
      const result = await setContractorLinkStatus({
        workerId: id,
        companyId,
        active: true,
      });
      setBusyIds((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
      if (!result.ok) {
        notify(result.error, { type: 'error' });
        return;
      }
      notify('Contractor reactivated.', { type: 'success' });
      refreshRow({ ...worker, workerStatus: 'active', linkStatus: 'active' });
    });
  }

  const columns: ReadonlyArray<SortableColumn<RowShape>> = [
    {
      key: '_avatar',
      label: '',
      sortable: false,
      render: (r) => {
        const url = photoUrlByWorker[r.workerId];
        return url ? (
          // biome-ignore lint/performance/noImgElement: remote Supabase signed-URL avatar, not a static asset
          <img
            src={url}
            alt=""
            width={34}
            height={34}
            style={{ width: 34, height: 34, borderRadius: '50%', objectFit: 'cover' }}
          />
        ) : (
          <div
            aria-hidden="true"
            style={{
              width: 34,
              height: 34,
              borderRadius: '50%',
              background: 'var(--navy, #1f3a68)',
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 700,
              fontSize: 12,
            }}
          >
            {initials(r._name)}
          </div>
        );
      },
    },
    {
      key: '_name',
      label: 'Name',
      sortable: true,
      cardTitle: true,
      accessor: (r) => r._name,
      // Clickable plain bold text (no button box) — the whole row is also a link.
      render: (r) => (
        <Link
          href={profileHref(r.workerId)}
          style={{ fontWeight: 600, color: 'inherit', textDecoration: 'none' }}
          onClick={(e) => e.stopPropagation()}
        >
          {r._name || '(no name)'}
        </Link>
      ),
    },
    {
      key: 'clients',
      label: 'Client',
      sortable: false,
      render: (r) => {
        const names = clientsByWorker[r.workerId];
        return names && names.length > 0 ? (
          names.map(clientAlias).join(', ')
        ) : (
          <span className="muted">—</span>
        );
      },
    },
    {
      key: 'role',
      label: 'Role',
      sortable: true,
      accessor: (r) => r.role ?? '',
      render: (r) => r.role ?? <span className="muted">—</span>,
    },
    {
      key: 'contract',
      label: 'Contract',
      sortable: true,
      accessor: (r) => r.contract,
      render: (r) => <Badge tone={r.contract === 'PT' ? 'bad' : 'neutral'}>{r.contract}</Badge>,
    },
    {
      key: '_benefits',
      label: 'Benefits',
      sortable: true,
      accessor: (r) =>
        BENEFITS.filter((b) => b.has(r))
          .map((b) => b.label)
          .join(', '),
      render: (r) => {
        const held = BENEFITS.filter((b) => b.has(r));
        if (held.length === 0) return <span className="muted">—</span>;
        return (
          <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
            {held.map((b) => {
              // Paid early this calendar year → the run pays/accrues none (allowances.ts).
              const paid = b.paidOn?.(r);
              const settled = paid?.slice(0, 4) === today.slice(0, 4);
              return (
                <Badge
                  key={b.key}
                  tone={settled ? 'neutral' : 'good'}
                  title={settled ? `${b.label} — paid early on ${paid}` : b.label}
                >
                  {b.short(r)}
                  {settled ? ' ✓' : ''}
                </Badge>
              );
            })}
          </span>
        );
      },
    },
    {
      key: 'payoutMethod',
      label: 'Payout',
      sortable: true,
      accessor: (r) => r.payoutMethod ?? '',
      render: (r) =>
        r.payoutMethod ? payoutMethodLabel(r.payoutMethod) : <Badge tone="warn">not set</Badge>,
    },
    {
      key: '_statusLabel',
      label: 'Status',
      sortable: true,
      accessor: (r) => r._statusLabel,
      render: (r) => {
        const sentAt = awaitingSignature[r.workerId];
        return (
          <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
            <Badge tone={r._statusLabel === 'active' ? 'good' : 'neutral'}>{r._statusLabel}</Badge>
            {sentAt && (
              <Badge
                tone="warn"
                title={`Contract sent ${sentAt.slice(0, 10)} — see the Contracts tab`}
              >
                Awaiting signature · {daysSince(sentAt, today)}d
              </Badge>
            )}
          </span>
        );
      },
    },
    {
      key: '_actions',
      label: '',
      sortable: false,
      render: (r) => (
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          <Link
            href={profileHref(r.workerId)}
            className="btn ghost sm"
            onClick={(e) => e.stopPropagation()}
          >
            Edit
          </Link>
          {/* Terminate keys off the WORKER's status, not the row label: someone
              between assignments reads 'inactive' (or 'ended' on this company's
              link) while `workers.status` is still 'inactive', and they used to
              get Reactivate only — so a contractor who fully quit could never be
              terminated, never had their tool credentials wiped, and never
              entered the pay-outstanding portal sunset (#95A). Both buttons show
              for them; the two states are independent. */}
          {r.workerStatus !== 'ended' && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busyIds.has(r.workerId)}
              // stopPropagation: the whole row is a link to the profile — without
              // this the row's onClick also fires, stacking the profile modal on
              // top of the confirm dialog and burying its Cancel (#006).
              onClick={(e) => {
                e.stopPropagation();
                handleTerminate(r);
              }}
            >
              Terminate
            </button>
          )}
          {r._statusLabel !== 'active' && (
            <button
              type="button"
              className="btn sm"
              disabled={busyIds.has(r.workerId)}
              onClick={(e) => {
                e.stopPropagation();
                handleReactivate(r);
              }}
            >
              Reactivate
            </button>
          )}
          {isOwner && (
            <button
              type="button"
              className="btn danger-outline sm"
              onClick={(e) => {
                e.stopPropagation();
                setDeleteTarget(r);
              }}
            >
              Delete
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <div className="card" style={{ marginBottom: 0 }}>
        <div className="actionbar">
          <div>
            <h2 style={{ margin: 0 }}>Contractors</h2>
            <p className="sub" style={{ margin: '4px 0 0' }}>
              Current company · {visibleRows.length} shown
              {inactiveCount > 0 ? ` · ${inactiveCount} inactive` : ''}. Click a row (or Edit) for
              the full profile.
            </p>
          </div>
          {/* flexWrap keeps this button cluster from forcing page-level horizontal
              scroll at 390px — it wraps onto its own lines instead (#022). */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <label
              style={{
                fontSize: 13,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />
              Show inactive
            </label>
            <select
              aria-label="Filter by benefit"
              value={benefit}
              onChange={(e) => setBenefit(e.target.value)}
              style={{ width: 'auto' }}
            >
              <option value="">All benefits</option>
              {BENEFITS.map((b) => (
                <option key={b.key} value={b.key}>
                  {b.label}
                </option>
              ))}
            </select>
            <button type="button" className="btn ghost" onClick={() => setShowPullWise(true)}>
              ⤓ Pull IDs from Wise
            </button>
            <button type="button" className="btn ghost" onClick={() => setShowBulk(true)}>
              ⇪ Bulk import
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => setShowAnnounce(true)}
              title="Post announcements to the contractor portal welcome page"
            >
              📣 Announcements
            </button>
            <button type="button" className="btn" onClick={() => setShowAdd(true)}>
              + Add contractor
            </button>
          </div>
        </div>

        {visibleRows.length === 0 && !isPending ? (
          <EmptyState
            icon="👥"
            message="No contractors match."
            action={
              <button type="button" className="btn" onClick={() => setShowAdd(true)}>
                Add your first contractor
              </button>
            }
          />
        ) : (
          <SortableTable
            columns={columns}
            rows={visibleRows}
            rowKey={(r) => r.workerId}
            filterPlaceholder="Filter by name, client, role…"
            defaultSort={{ key: '_name' }}
            onRowClick={(r) => router.push(profileHref(r.workerId))}
          />
        )}
      </div>

      {showAdd && (
        <AddContractorWizard
          companyId={companyId}
          companyName={companies.find((c) => c.id === companyId)?.name ?? ''}
          countersigners={countersigners}
          onClose={() => setShowAdd(false)}
          onCreated={() => {
            setShowAdd(false);
            router.refresh();
          }}
        />
      )}

      {showBulk && <BulkImportModal companyId={companyId} onClose={() => setShowBulk(false)} />}

      {showPullWise && <PullWiseRecipientsModal onClose={() => setShowPullWise(false)} />}

      {showAnnounce && (
        <Modal onClose={() => setShowAnnounce(false)} maxWidth={640}>
          <AnnouncementsCard announcements={announcements} />
        </Modal>
      )}

      {terminateTarget && (
        <EndEngagementModal
          name={fullName(terminateTarget)}
          busy={busyIds.has(terminateTarget.workerId)}
          onConfirm={({ lastDay, reason }) => {
            const target = terminateTarget;
            setTerminateTarget(null);
            runTerminate(target, lastDay, reason);
          }}
          onCancel={() => setTerminateTarget(null)}
        />
      )}

      {reactivateTarget && (
        <ConfirmDangerModal
          title="Reactivate contractor"
          message={`Reactivate ${fullName(reactivateTarget)}? They will be included in payroll calculations again.`}
          confirmLabel="Reactivate"
          busy={busyIds.has(reactivateTarget.workerId)}
          onConfirm={() => {
            const target = reactivateTarget;
            setReactivateTarget(null);
            runReactivate(target);
          }}
          onCancel={() => setReactivateTarget(null)}
        />
      )}

      {deleteTarget && (
        <ConfirmDangerModal
          title="Delete contractor permanently"
          message={`Permanently delete ${fullName(deleteTarget)}? This removes their portal login, rates, onboarding, signed agreements, and uploaded documents.`}
          consequence="⚠ This ALSO destroys their signed agreement(s). Cannot be undone. Blocked if they have any payroll or time history — deactivate instead."
          confirmWord={fullName(deleteTarget) || 'DELETE'}
          confirmLabel="Delete forever"
          busy={deleting}
          onConfirm={() => {
            const target = deleteTarget;
            setDeleting(true);
            startTransition(async () => {
              const res = await deleteContractor({
                workerId: target.workerId,
                force: true,
              });
              setDeleting(false);
              setDeleteTarget(null);
              if (!res.ok) {
                notify(res.error, { type: 'error' });
                return;
              }
              notify('Contractor deleted.', { type: 'success' });
              router.refresh();
            });
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}

/** Whole days between an ISO timestamp and today's ISO date (never negative). */
function daysSince(iso: string, today: string): number {
  return Math.max(0, Math.floor((Date.parse(today) - Date.parse(iso)) / 86_400_000));
}

function isActive(w: RosterWorker): boolean {
  return w.workerStatus === 'active' && w.linkStatus === 'active';
}

/** Terminated beats between-assignments: either status reading 'ended' means gone. */
function statusLabel(w: RosterWorker): RowShape['_statusLabel'] {
  if (w.workerStatus === 'ended' || w.linkStatus === 'ended') return 'ended';
  return isActive(w) ? 'active' : 'inactive';
}

function buildRows(roster: RosterWorker[]): RowShape[] {
  return roster.map((w) => ({
    ...w,
    _name: fullName(w),
    _statusLabel: statusLabel(w),
  }));
}
