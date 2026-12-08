/**
 * Zod schemas for payroll trust boundaries (server-action inputs).
 * Every server action validates its input with these before touching data
 * (ADR pattern: Zod at every trust boundary).
 */

import { z } from 'zod';
import { periodFor } from '@/lib/dates/periods';
import { uuid } from './uuid';

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO date (YYYY-MM-DD)');

export const BenefitRunTypeSchema = z.enum(['bonus', 'thirteenth', 'ha']);

export const PeriodKeySchema = z.object({
  companyId: uuid(),
  periodStart: IsoDateSchema,
  periodEnd: IsoDateSchema,
  /** Which batch on these dates — a benefit run can share a day with the
   *  sessions batch (migration 51). Omitted = the regular run / sessions batch. */
  runType: z.enum(['standard', ...BenefitRunTypeSchema.options]).optional(),
});
export type PeriodKey = z.infer<typeof PeriodKeySchema>;

export const PayoutMethodSchema = z.enum(['wise', 'bpi', 'gcash', 'paymaya', 'paypal', 'other']);

/** Pay list "Via" change — any period state; 'other' carries the specified text. */
export const SetPaymentViaSchema = z
  .object({
    companyId: uuid(),
    paymentId: uuid(),
    payoutMethod: z.enum(['wise', 'bpi', 'other']),
    other: z.string().trim().min(1).max(80).optional(),
  })
  .refine((v) => v.payoutMethod !== 'other' || !!v.other, {
    message: 'Say how it was paid.',
    path: ['other'],
  });

/**
 * RP-28: a misc amount carries MAGNITUDE only — `kind` carries the sign
 * (`miscTotal` negates 'deduction' and adds everything else). An unvalidated
 * `{kind:'deduction', amount:-5000}` therefore ADDED ₱5,000 to net instead of
 * subtracting it. The editor only ever emits amounts > 0, so requiring a finite
 * non-negative number rejects nothing the UI can produce. Strings are checked on
 * their numeric value because the column is jsonb and stores either.
 */
const magnitude = z
  .union([z.number(), z.string()])
  .nullish()
  .refine((v) => v == null || (Number.isFinite(Number(v)) && Number(v) >= 0), {
    message: 'Misc amounts and hours must be a positive number — the kind carries the sign.',
  });

export const MiscItemSchema = z.object({
  kind: z.string().min(1),
  label: z.string().optional(),
  amount: magnitude,
  hours: magnitude,
});

/** Effective-dated rate save (legacy `saveRate`/`upsertRate`). PHP major units. */
export const RateSaveSchema = z.object({
  workerId: uuid(),
  companyId: uuid(),
  amountPhp: z.number().positive().multipleOf(0.01),
  effectiveStart: IsoDateSchema,
});
export type RateSaveInput = z.infer<typeof RateSaveSchema>;

/** Move an existing rate row's effective_start (the prior row's end follows). */
export const RateMoveSchema = z.object({
  rateId: uuid(),
  workerId: uuid(),
  companyId: uuid(),
  effectiveStart: IsoDateSchema,
});

/**
 * Batch calculate request (legacy `calculate`/`calcBatch`).
 *
 * F11: includeThirteenth defaults to false to match the UI (the 13th-month
 * accrual is an explicit, opt-in year-end run; a default of true would have any
 * caller that omits the flag over-accrue on every period).
 *
 * New-3: periodStart/periodEnd must be a canonical semi-monthly period
 * (1–15 or 16–EOM). Arbitrary/overlapping ranges would create distinct
 * pay_periods that each pull the shared work_dates and double-pay them.
 */
export const CalculateDraftSchema = PeriodKeySchema.extend({
  /**
   * RP-66: display-only. The server IGNORES this and derives the stored pay
   * date from periodFor(periodStart) — the arrears rule, not the caller. Kept
   * on the schema because the payroll shell still posts it.
   */
  payDate: IsoDateSchema,
  includeHealthAllowance: z.boolean().default(true),
  includeThirteenth: z.boolean().default(false),
  /** PHP per USD, display reference only. */
  fxRate: z.number().positive().optional(),
}).superRefine((val, ctx) => {
  const canonical = periodFor(val.periodStart);
  if (canonical.start !== val.periodStart || canonical.end !== val.periodEnd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Period must be a semi-monthly range (expected ${canonical.start} → ${canonical.end}).`,
      path: ['periodEnd'],
    });
  }
});
export type CalculateDraftInput = z.infer<typeof CalculateDraftSchema>;

/* ---------- new schemas for payroll/process screens ---------- */

export const LockPeriodSchema = PeriodKeySchema.extend({
  /** When true the caller already confirmed missing-rate / inactive rows. */
  confirmed: z.boolean().optional(),
});
export type LockPeriodInput = z.infer<typeof LockPeriodSchema>;

export const UnlockPeriodSchema = PeriodKeySchema.extend({
  reason: z.string().min(1, 'Reason is required'),
});
export type UnlockPeriodInput = z.infer<typeof UnlockPeriodSchema>;

export const UpdatePaymentRowSchema = z.object({
  paymentId: uuid(),
  companyId: uuid(),
  /** PHP major units — null = clear the override */
  grossPhpOverride: z.number().positive().nullable().optional(),
  haPhp: z.number().min(0).optional(),
  t13Php: z.number().min(0).nullable().optional(),
  pddPhp: z.number().min(0).optional(),
  bonusPhp: z.number().min(0).optional(),
  miscItems: z.array(MiscItemSchema).optional(),
  payoutMethod: PayoutMethodSchema.nullable().optional(),
  fxRate: z.number().positive().optional(),
});
export type UpdatePaymentRowInput = z.infer<typeof UpdatePaymentRowSchema>;

/** F6: restore a recalc undo snapshot. */
export const RestoreSnapshotSchema = z.object({
  companyId: uuid(),
  periodId: uuid(),
  /**
   * RP-23: IGNORED. The server restores the snapshot calculateDraft parked on
   * the period; these rows used to be inserted verbatim, money columns/`status`/
   * `paid_at` included. Kept optional because the payroll shell still posts it.
   */
  snapshot: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type RestoreSnapshotInput = z.infer<typeof RestoreSnapshotSchema>;

export const DeleteStatementSchema = z.object({
  paymentId: uuid(),
  companyId: uuid(),
});
export type DeleteStatementInput = z.infer<typeof DeleteStatementSchema>;

export const DeleteAllStatementsSchema = PeriodKeySchema;
export type DeleteAllStatementsInput = z.infer<typeof DeleteAllStatementsSchema>;

export const MarkPaidSchema = z.object({
  paymentIds: z.array(uuid()).min(1),
  companyId: uuid(),
  paidAt: z.string().datetime().optional(),
});
export type MarkPaidInput = z.infer<typeof MarkPaidSchema>;

/* RP-53: MarkUnpaidSchema removed with the per-row `markUnpaid` action it was
 * the only input for — see the note in src/server/actions/payroll.ts. */

export const MarkAllUnpaidSchema = z.object({
  periodId: uuid(),
  companyId: uuid(),
});
export type MarkAllUnpaidInput = z.infer<typeof MarkAllUnpaidSchema>;

/** What a slice of an outside payment was for. */
export const OutsideDesignationKindSchema = z.enum([
  'backpay',
  'thirteenth_month',
  'health_allowance',
  'pto',
  'lunch',
  'other',
]);
export type OutsideDesignationKind = z.infer<typeof OutsideDesignationKindSchema>;

/** Display names — shared by the form and the note the service writes. */
export const OUTSIDE_DESIGNATION_LABELS: Record<OutsideDesignationKind, string> = {
  backpay: 'Backpay',
  thirteenth_month: '13th Month',
  health_allowance: 'Health Allowance',
  pto: 'PTO',
  lunch: 'Lunch',
  other: 'Other',
};

export const OutsideDesignationSchema = z.object({
  kind: OutsideDesignationKindSchema,
  /** Required for 'other' — the name the line shows (receipt included). */
  label: z.string().trim().max(120).optional(),
  amountPhp: z.number().positive().multipleOf(0.01),
  /** Admin-side note; goes into the payment note, never the receipt. */
  note: z.string().trim().max(300).optional(),
});
export type OutsideDesignation = z.infer<typeof OutsideDesignationSchema>;

/**
 * Record an OUTSIDE payment — a remittance made without the app (BPI/GCash by
 * hand, or a Wise transfer sent from the Wise site). The row is a record of
 * money that already moved: it enters 'sent' with `paidOn`, and a Wise row is
 * then matched/reconciled by the existing /batches machinery.
 *
 * `designations` splits the amount by what it paid for (13th/HA/Lunch land on
 * their native columns, the rest as labeled misc earnings); anything
 * undesignated stays as base pay. `amountPhp` remains the TOTAL remitted —
 * it is what Wise matching keys on.
 */
export const RecordOutsidePaymentSchema = PeriodKeySchema.extend({
  workerId: uuid(),
  amountPhp: z.number().positive().multipleOf(0.01),
  paidOn: IsoDateSchema,
  payoutMethod: PayoutMethodSchema,
  /** Bank / Wise transfer reference number, recorded on the note. */
  transferRef: z.string().trim().max(120).optional(),
  designations: z.array(OutsideDesignationSchema).max(12).default([]),
  reference: z.string().trim().max(500).optional(),
}).superRefine((val, ctx) => {
  const sumC = val.designations.reduce((s, d) => s + Math.round(d.amountPhp * 100), 0);
  if (sumC > Math.round(val.amountPhp * 100)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Designated amounts (₱${(sumC / 100).toLocaleString()}) exceed the payment amount.`,
      path: ['designations'],
    });
  }
  val.designations.forEach((d, i) => {
    if (d.kind === 'other' && !d.label?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Name the 'Other' designation.",
        path: ['designations', i, 'label'],
      });
    }
  });
});
export type RecordOutsidePaymentInput = z.infer<typeof RecordOutsidePaymentSchema>;

/**
 * Import a Wise transfer the app has no payment row for, as an outside payment.
 * Only the INTENT comes from the admin — who, which period, what it was for.
 * The amount, the paid date and the status are read from Wise server-side.
 */
export const ImportWiseTransferSchema = PeriodKeySchema.extend({
  workerId: uuid(),
  transferId: z.string().regex(/^\d{1,20}$/, 'Not a Wise transfer number.'),
  designations: z.array(OutsideDesignationSchema).max(12).default([]),
  reference: z.string().trim().max(500).optional(),
}).superRefine((val, ctx) => {
  val.designations.forEach((d, i) => {
    if (d.kind === 'other' && !d.label?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Name the 'Other' designation.",
        path: ['designations', i, 'label'],
      });
    }
  });
});
export type ImportWiseTransferInput = z.infer<typeof ImportWiseTransferSchema>;

/* ---------- off-cycle per-session / per-hour pay ---------- */

export const OffCyclePayBasisSchema = z.enum(['per_session', 'per_hour']);
export type OffCyclePayBasis = z.infer<typeof OffCyclePayBasisSchema>;

/**
 * Add an off-cycle pay entry to a worker's row on the (open) period.
 *  - mode 'pick'  : pay existing approved, unpaid sessions by their ids
 *                   (per_session only); amount = Σ units × rate.
 *  - mode 'manual': type the entry (date + units/hours + description); amount =
 *                   units × rate, or an explicit amountPhp.
 * The period need not contain the session/work date — that is the whole point —
 * but the action refuses a locked/paid period and the DB guards double-pay.
 */
export const AddOffCyclePaySchema = PeriodKeySchema.extend({
  workerId: z.string().uuid(),
  basis: OffCyclePayBasisSchema,
  description: z.string().min(1, 'Description is required').max(200),
  mode: z.enum(['pick', 'manual']),
  /** pick mode: service_sessions ids to pay (per_session only). */
  sessionIds: z.array(z.string().uuid()).optional(),
  /** manual mode: the work/session date (may be outside the period window). */
  workDate: IsoDateSchema.optional(),
  /** manual mode: sessions (per_session) or hours (per_hour). */
  units: z.number().positive().optional(),
  /** Optional explicit amount (PHP major units); else computed units × rate. */
  amountPhp: z.number().positive().multipleOf(0.01).optional(),
}).superRefine((val, ctx) => {
  if (val.mode === 'pick') {
    if (val.basis !== 'per_session')
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Pick mode is for per-session pay.',
        path: ['mode'],
      });
    if (!val.sessionIds || val.sessionIds.length === 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Select at least one session.',
        path: ['sessionIds'],
      });
  } else {
    if (!val.workDate)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A date is required.',
        path: ['workDate'],
      });
    if (val.units == null && val.amountPhp == null)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter units/hours or an amount.',
        path: ['units'],
      });
  }
});
export type AddOffCyclePayInput = z.infer<typeof AddOffCyclePaySchema>;

export const RemoveOffCyclePaySchema = z.object({
  companyId: z.string().uuid(),
  itemId: z.string().uuid(),
  /** Required by the service when the item is a 13th-month / HA run line. */
  reason: z.string().trim().min(1).max(500).optional(),
});
export type RemoveOffCyclePayInput = z.infer<typeof RemoveOffCyclePaySchema>;

/**
 * Add a salaried (FT/PT) catch-up entry: leftover approved hours from an
 * already-locked/paid ORIGINAL period, paid on the (open) target period as an
 * off-cycle ledger row priced by the engine's strict cap. The amount is always
 * recomputed server-side.
 */
export const AddSalariedCatchUpSchema = PeriodKeySchema.extend({
  workerId: z.string().uuid(),
  /** Any date inside the ORIGINAL locked/paid period (canonicalized to it). */
  originalPeriodDate: IsoDateSchema,
  /** Leftover hours to catch up. */
  hours: z.number().positive().max(744),
  description: z.string().max(200).optional(),
});
export type AddSalariedCatchUpInput = z.infer<typeof AddSalariedCatchUpSchema>;

export const ToggleWiseRowLockSchema = z.object({
  paymentId: uuid(),
  companyId: uuid(),
  /** Lock: provide a timestamp. Unlock: omit or null. */
  lockedAt: z.string().datetime().nullable().optional(),
  reason: z.string().min(1).optional(),
});
export type ToggleWiseRowLockInput = z.infer<typeof ToggleWiseRowLockSchema>;

/** Lift a re-sign-package pay hold by hand (wizard decision 9) — the note is the logged reason. */
export const LiftPaymentHoldSchema = z.object({
  companyId: uuid(),
  paymentId: uuid(),
  note: z.string().trim().min(1, 'Say why the hold is lifted.').max(500),
});
export type LiftPaymentHoldInput = z.infer<typeof LiftPaymentHoldSchema>;

/** Record that a contractor's health allowance was already paid this year. */
export const MarkHaPaidEarlySchema = z.object({
  companyId: uuid(),
  workerId: uuid(),
  paidOn: IsoDateSchema,
});

/** Benefit run (bonus / 13th month / health allowance) — see src/server/benefit-runs.ts. */
export const BenefitRunQuoteSchema = z.object({
  companyId: uuid(),
  runType: BenefitRunTypeSchema,
  /** 13th runs only; the service defaults to half. */
  portion: z.enum(['half', 'full']).optional(),
  /** Stack the lines onto this open batch instead of the run type's own. */
  periodId: uuid().optional(),
});

export const AddBenefitRunLinesSchema = BenefitRunQuoteSchema.extend({
  lines: z
    .array(
      z.object({
        workerId: uuid(),
        amountPhp: z.number().positive('Enter an amount above ₱0.').max(10_000_000),
        reason: z.string().trim().max(500).optional(),
      }),
    )
    .min(1, 'No contractors selected.')
    .max(500),
});
