/**
 * Core MongoDB document shapes for MandalHisab.
 *
 * Conventions
 * - All money is stored as integer paise (`...Paise`, a JS safe integer). Never floats.
 * - Calendar dates without a time (due dates, transaction dates) are stored as a Date at
 *   00:00:00.000 UTC representing that calendar day in the organization's timezone.
 * - Every organization-specific document carries `organizationId` (tenant isolation).
 * - Financial history is append-only: corrections are reversal/adjustment documents.
 */
import type { ObjectId } from "mongodb";

export type Id = ObjectId;

interface Timestamps {
  createdAt: Date;
  updatedAt: Date;
}

/* ------------------------------------------------------------------ Users / auth */

export interface UserDoc extends Timestamps {
  _id: Id;
  name: string;
  email: string; // lower-cased, unique
  phone?: string;
  /** Accounts made with Google / Apple get a random one: "Forgot password" sets a real password. */
  passwordHash: string;
  /** Sign in with Google / Apple: the provider's id for this person ("sub"), once they have used it. */
  oauth?: { google?: string; apple?: string };
  /** Apple's refresh token from the last Sign in with Apple, revoked when the account is deleted */
  appleAuth?: { refreshToken: string; clientId: string } | null;
  emailVerifiedAt?: Date | null;
  /** Set on accounts created after email verification became required: no sign-in until verified. Older accounts lack it. */
  mustVerifyEmail?: boolean;
  isPlatformAdmin: boolean;
  status: "active" | "deactivated";
  lastLoginAt?: Date;
  /** Bumped on password change / deactivation; sessions issued before are invalid. */
  sessionVersion: number;
  /** Language picked in the app (English / ગુજરાતી / हिन्दी): notifications and pushes use it. */
  language?: "en" | "gu" | "hi";
  /** Phone push notifications for this account: false = never push to any of their phones (absent = on). In-app notifications still show. */
  pushEnabled?: boolean;
  /** Personal Hisab: when the starter wallet and categories were made (first visit). */
  personalSetupAt?: Date;
  /** Personal Hisab: overall monthly spending limit; null/absent = none. */
  personalMonthlyBudgetPaise?: number | null;
  /** Personal Hisab: push when spending reaches 80 % / goes over a budget (absent = on). */
  personalBudgetAlerts?: boolean;
  /** "You can spend today": the day of the month the salary comes (0 = no fixed day: planned to the end of the month; null / absent = not set up) */
  personalSalaryDay?: number | null;
  /** Personal Hisab: the evening push "did you note today's spending?" ("HH:MM", India time; null/absent = off). Main book only. */
  personalNudgeTime?: string | null;
  /** the week's spending, pushed on Sunday evening (services/personal-weekly) */
  personalWeekly?: boolean;
  /** the Sunday it was last sent for */
  personalWeeklySentOn?: Date | null;
  /** the day the evening push was last looked at (one a day) */
  personalNudgeSentOn?: Date | null;
  /** Personal Hisab: what a new entry starts with, so it needn't be picked every time. */
  personalDefaults?: { walletId?: Id | null; expenseCategoryId?: Id | null; incomeCategoryId?: Id | null } | null;
  /** Personal Hisab: copy the person's own Mandal money (hapta paid, upad, withdrawals …) into their book. */
  personalMandalSync?: { enabled: boolean; walletId?: Id | null; fromDate: Date } | null;
  personalMandalSyncedAt?: Date | null;
  /** Personal Hisab: the name the person gave their main book (absent = "Personal") */
  personalBookName?: string | null;
}

export interface SessionDoc {
  _id: Id;
  userId: Id;
  tokenHash: string; // sha256 of the opaque bearer token
  sessionVersion: number;
  createdAt: Date;
  expiresAt: Date; // TTL index
  lastUsedAt: Date;
  userAgent?: string;
  ip?: string;
}

export interface AuthTokenDoc {
  _id: Id;
  userId: Id;
  purpose: "email_verification" | "password_reset";
  tokenHash: string;
  expiresAt: Date; // TTL index
  usedAt?: Date | null;
  createdAt: Date;
}

export interface RateLimitDoc {
  _id: string; // bucket key
  count: number;
  expiresAt: Date; // TTL index
}

/* ------------------------------------------------------------------ Organizations */

export type OrgStatus = "pending" | "active" | "suspended" | "archived";

export interface ManagerPermissionFlags {
  canCreateLoans: boolean;
  canApproveLoans: boolean;
  canModifyInterest: boolean;
  canApproveExpenses: boolean;
  canVerifyPayments: boolean;
  canManageSchemes: boolean;
  canAccessSensitiveReports: boolean;
  canManageAccounts: boolean;
  canRecordWithdrawals: boolean;
  canDistributeInterest: boolean;
}

export interface ExpenseCategory {
  key: string; // slug, used in ledger account key expense:<key>
  name: string;
  isActive: boolean;
}

export interface OrganizationSettings {
  /** Month-end close: the last day of the latest closed month. Nothing dated on or before it can be recorded, changed or reversed until an admin reopens it. */
  closedThrough?: Date | null;
  financialYearStartMonth: number; // 1-12 (India: 4 = April)
  /** ISO 4217 code (2-decimal currencies only, see lib/currency.ts). Default INR. */
  currency: string;
  timezone: string; // IANA, default Asia/Kolkata
  receiptPrefix: string;
  requirePaymentVerification: boolean; // payments recorded by managers stay pending until verified
  expenseApprovalThresholdPaise: number; // expenses above this need approval; 0 = always
  reminderDaysBefore: number[]; // e.g. [3, 0]
  overdueReminderEveryDays: number; // 0 = disabled
  managerPermissions: ManagerPermissionFlags;
  expenseCategories: ExpenseCategory[];
  /** Derived on load from `upi` (see org-defaults): ["cash"] or ["cash", "upi"]. */
  paymentMethods: string[];
  /** UPI: when on, payments can be marked UPI and members can pay the Mandal's UPI ID from the app. */
  upi: UpiSettings;
  installmentHorizonMonths: number; // how far ahead open-ended schemes are generated
  /** The Mandal's main monthly hapta (backed by a primary scheme). Absent until set up. */
  monthlyHapta?: MonthlyHaptaSettings | null;
  /**
   * How hapta is treated in the books:
   *  - member_savings: contributions belong to members (credited to their balance; liability
   *    "member funds"); interest credited to members is a Mandal expense; withdrawals pay it out.
   *  - income: contributions are Mandal income (classic Mandal/festival fund).
   */
  haptaTreatment: "member_savings" | "income";
  interest: InterestSettings;
  withdrawals: { allowExceptions: boolean };
  /** Loans from the Mandal fund: interest-only, charged monthly on the outstanding amount. */
  fundLoans: {
    defaultMonthlyRate: string;
    dueDay: number;
    allowMemberRequests: boolean;
    /**
     * How upad interest is counted (fixed on each upad when given):
     *  - month (default): whole calendar months — the month given is free, then monthly rate % on
     *    what was outstanding at the end of the previous month
     *  - days: by the day, on the Mandal's own cycle — from each month's hapta due date to the
     *    next (no monthly hapta: the upad interest due day); the part cycle it is given in and
     *    part cycles after a repayment are charged for their days (upad-cycle.ts)
     */
    interestBy?: "month" | "days";
    /** Another member stands guarantor for an upad: not used, may be named, or must have agreed before it is given (upad-guarantor.service) */
    guarantor?: "off" | "optional" | "required";
    /** When on, every new upad must be returned in `count` equal monthly installments (with the interest). */
    installments: { enabled: boolean; count: number; /** only upad of more than this (paise); 0 = every upad */ minAmountPaise: number };
  };
  membership: { discoverable: boolean; allowJoinRequests: boolean; autoCreateMember: boolean };
  /** Last month the Mandal runs (YYYY-MM). No hapta is created after it. Absent/null = no end. */
  endMonth?: string | null;
  /** Closing & settlement progress (see settlement.service). */
  settlement?: SettlementState | null;
  /** Set once the paper hisab of an existing Mandal has been brought in (opening-import.service). */
  openingImport?: OpeningImportState | null;
  /** A Mandal that was already running when it was created here: the date its paper registers were closed (the setup starts from it). */
  runningSetup?: { closedOn: Date } | null;
}

/** What was brought in from the paper books, and when. */
export interface OpeningImportState {
  at: Date;
  by: Id;
  /** the paper books were closed at the end of this day */
  cutoverDate: Date;
  /** first hapta month kept in the app (YYYY-MM) */
  haptaStartMonth: string;
  members: number;
  savingsPaise: number;
  upadPaise: number;
  interestDuePaise: number;
  cashPaise: number;
  mandalOwnPaise: number;
  /** the unpaid upad interest was already added to members' savings on paper */
  interestInSavings?: boolean;
  /** hapta still unpaid on the paper hisab, brought in as one due per member in the closing month */
  haptaDuePaise?: number;
  /** that unpaid hapta was already added to members' savings on paper */
  haptaInSavings?: boolean;
  note?: string;
}

export interface SettlementState {
  startedAt: Date;
  startedBy: Id;
  /** each "share out the Mandal's own money" step */
  distributions: { at: Date; totalPaise: number; transactionId: Id | null; perShare: number; shares: number }[];
  payouts: { memberId: Id; at: Date; netPaise: number; grossPaise: number; upadSettledPaise: number; withdrawalId: Id | null }[];
  closedAt?: Date | null;
}

export interface UpiSettings {
  enabled: boolean;
  /** The Mandal's UPI account (a FinancialAccount of type "upi") members pay into. */
  accountId: Id | null;
}

export interface MonthlyHaptaSettings {
  schemeId: Id;
  amountPaise: number;
  dueDay: number;
  startDate: Date; // first day of the first hapta month
}

export interface InterestSettings {
  defaultMode: "manual" | "rate";
  /** Monthly rate as a decimal percent string, e.g. "1" = 1% per month */
  monthlyRate: string;
  /**
   * Rate-based eligible balance:
   *  - previous_month_closing: member balance at the end of the previous month (default)
   *  - hapta_contributions: total hapta contributed up to the end of the previous month
   */
  basis: "previous_month_closing" | "hapta_contributions";
}

export interface OrganizationDoc extends Timestamps {
  _id: Id;
  name: string;
  /** Spellings admins added in settings so people find the Mandal in English ("Goti Parivar, Gotee"). */
  nameEnglish?: string | null;
  /** Search-only: automatic English spellings of a Gujarati/Hindi name + nameEnglish (lib/transliterate). */
  nameLatin?: string | null;
  code: string; // unique short join code
  slug: string;
  logoUrl?: string;
  address?: string;
  city?: string;
  state?: string;
  pincode?: string;
  contactPhone?: string;
  contactEmail?: string;
  registrationNumber?: string;
  registrationDetails?: string;
  description?: string;
  status: OrgStatus;
  statusReason?: string;
  createdBy: Id;
  settings: OrganizationSettings;
  /** The monthly routine (month-routine.service): what the hisab can't know by itself. */
  routine?: {
    /** who was sent a reminder, and when (the latest for each) */
    reminded?: { memberId: Id; at: Date }[];
    /** by month (YYYY-MM) */
    months?: Record<string, { cash?: { countedPaise: number; bookPaise: number; at: Date; byName: string }; summaryAt?: Date }>;
  };
}

export type OrgRole = "admin" | "manager" | "member";

export interface OrganizationMembershipDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  userId: Id;
  role: OrgRole;
  status: "pending" | "active" | "rejected" | "deactivated";
  /** Link to the member register entry representing this user (for self-service). */
  memberId?: Id | null;
  requestMessage?: string;
  approvedBy?: Id;
  approvedAt?: Date;
  /** the person pinned this Mandal to the top of their own list (the newest pin comes first) */
  pinnedAt?: Date;
}

export interface InvitationDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  email: string;
  role: OrgRole;
  memberId?: Id | null;
  tokenHash: string;
  status: "pending" | "accepted" | "revoked" | "expired";
  invitedBy: Id;
  expiresAt: Date;
}

/* ------------------------------------------------------------------ Members */

export interface MemberDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  membershipNumber: string; // unique per org
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  joiningDate: Date;
  status: "active" | "inactive" | "left";
  userId?: Id | null;
  notes?: string;
  /** How many haptas this member pays each month (e.g. 3 × ₹500). Default 1. */
  haptaShares?: number;
  /** the earlier English spelling, kept when the name is changed to Gujarati / Hindi (searched too) */
  nameEnglish?: string | null;
  /** place in the Mandal's own order of members (set by dragging them into order); lists follow it */
  position?: number;
  searchText: string; // lower-cased name/number/phone for search
  /**
   * Cached member balance (paise) = Σ memberLedger credits − debits. Maintained ONLY by
   * postMemberEntry() inside transactions; used as a concurrency guard for withdrawals.
   */
  balancePaise?: number;
  /**
   * Joining partway through (after the hapta's first month): the member buys in at the price of a
   * share — see membership.service. Absent for members who were there from the start.
   */
  joining?: MemberJoining;
  /** Leaving partway through: paid their balance + share of the Mandal's own money, then marked "left". */
  leaving?: MemberLeaving;
  /**
   * Upad interest paid ahead (e.g. ₹200 paid when ₹187.50 was due → ₹12.50). Used automatically
   * for the next interest due on any of the member's upads; held in liability:upad_advance and not
   * shared among members until used. See upad-interest.service.
   */
  upadAdvancePaise?: number;
  /** the member's private read-only hisab link (member-link.service): which version is live, and whether it's on */
  shareLink?: { version: number; active: boolean };
}

export interface MemberJoining {
  status: "due" | "paid" | "waived";
  since: Date;
  at?: Date;
  by?: Id;
  date?: Date;
  shares?: number;
  /** price of one share when they paid: savings part + Mandal's-own-money part */
  perShareSavingsPaise?: number;
  perShareMandalPaise?: number;
  /** what they paid: savings credited to their balance + their part of the Mandal's own money */
  savingsPaise?: number;
  mandalSharePaise?: number;
  totalPaise?: number;
  transactionId?: Id | null;
  reason?: string;
}

export interface MemberLeaving {
  status: "in_progress" | "done";
  key: string;
  startedAt: Date;
  at?: Date;
  by: Id;
  date: Date;
  shares: number;
  savingsPaise: number;
  mandalSharePaise: number;
  upadSettledPaise: number;
  netPaise: number;
  withdrawalId?: Id | null;
  reason?: string;
}

/* ------------------------------------------------------------------ Member ledger (savings) */

export type MemberEntryKind =
  | "opening"
  | "hapta"
  | "interest"
  | "withdrawal"
  | "adjustment"
  | "reversal";

export interface MemberLedgerEntryDoc {
  _id: Id;
  organizationId: Id;
  memberId: Id;
  date: Date;
  kind: MemberEntryKind;
  creditPaise: number;
  debitPaise: number;
  description: string;
  /** e.g. "2026-10" for hapta/interest */
  period?: string;
  sourceType: "payment" | "interestRun" | "withdrawal" | "opening" | "adjustment" | "fundLoanPayment" | "settlement" | "joining" | "leaving";
  sourceId: Id;
  transactionId?: Id | null;
  /** Unique per org when set: prevents double interest / double opening balance / double posting */
  dedupeKey?: string;
  reversalOf?: Id | null;
  createdBy: Id;
  createdAt: Date;
}

export interface InterestRunDoc {
  _id: Id;
  organizationId: Id;
  period: string; // YYYY-MM
  mode: "manual" | "rate";
  monthlyRate?: string | null;
  basis?: InterestSettings["basis"] | null;
  basisDate?: Date | null; // eligible balance measured at end of this date
  creditDate: Date;
  entries: { memberId: Id; eligibleBalancePaise: number | null; interestPaise: number; ledgerEntryId: Id }[];
  totalPaise: number;
  status: "finalized";
  transactionId: Id;
  idempotencyKey: string;
  note?: string;
  createdBy: Id;
  createdAt: Date;
}

export interface WithdrawalDoc {
  _id: Id;
  organizationId: Id;
  number: string; // WDL/2026-27/000001
  memberId: Id;
  amountPaise: number;
  date: Date;
  accountId: Id;
  note?: string;
  balanceBeforePaise: number;
  balanceAfterPaise: number;
  exceptionReason?: string | null;
  status: "paid" | "reversed";
  idempotencyKey: string;
  transactionId: Id;
  ledgerEntryId: Id;
  reversalReason?: string;
  reversalTransactionId?: Id;
  recordedBy: Id;
  createdAt: Date;
}

/* ------------------------------------------------------------------ Hapta schemes */

export type Frequency =
  | "weekly"
  | "biweekly"
  | "monthly"
  | "bimonthly"
  | "every_three_months"
  | "quarterly"
  | "half_yearly"
  | "yearly"
  | "custom"
  | "one_time";

export interface CustomInterval {
  unit: "day" | "week" | "month";
  count: number;
}

export interface LateFeeRule {
  enabled: boolean;
  type: "fixed" | "percent";
  /** fixed: paise; percent: basis points of installment amount (100 = 1%) */
  value: number;
  graceDays: number;
}

export interface SchemeOverride {
  sequence: number;
  dueDate?: Date;
  amountPaise?: number;
  skip?: boolean;
  reason: string;
  createdBy: Id;
  createdAt: Date;
}

export interface AmountRevision {
  effectiveFrom: Date; // applies to installments due on/after this date
  amountPaise: number;
  reason?: string;
  createdBy: Id;
  createdAt: Date;
}

export interface HaptaSchemeDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  /** The Mandal's main monthly hapta scheme (driven by settings.monthlyHapta) */
  isPrimary?: boolean;
  name: string;
  description?: string;
  startDate: Date;
  endDate?: Date | null;
  frequency: Frequency;
  customInterval?: CustomInterval | null;
  dueDay?: number | null; // 1-31 for month-based frequencies (clamped to month end)
  amountPaise: number; // default per-installment amount
  amountMode: "fixed" | "member_specific";
  numberOfInstallments?: number | null;
  targetAmountPaise?: number | null;
  graceDays: number;
  lateFee: LateFeeRule;
  status: "draft" | "active" | "paused" | "closed";
  pausedAt?: Date | null;
  amountRevisions: AmountRevision[];
  overrides: SchemeOverride[];
  notes?: string;
  attachments?: AttachmentRef[];
  createdBy: Id;
}

export interface MemberSchemeEnrollmentDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  schemeId: Id;
  memberId: Id;
  amountPaise?: number | null; // member-specific override
  /** hapta shares: each installment is the amount × shares (default 1) */
  shares?: number;
  startDate: Date;
  status: "active" | "exited";
  generatedUpTo?: Date | null;
  lastSequence: number;
}

export type InstallmentState = "active" | "deferred" | "waived" | "cancelled";
export type InstallmentStatus =
  | "upcoming"
  | "pending"
  | "partially_paid"
  | "paid"
  | "overdue"
  | "deferred"
  | "waived"
  | "cancelled";

export interface InstallmentDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  schemeId: Id;
  enrollmentId: Id;
  memberId: Id;
  sequence: number; // unique per enrollment
  periodLabel: string;
  dueDate: Date;
  amountPaise: number;
  penaltyPaise: number;
  /** Derived cache maintained ONLY by verified payment allocation / reversal inside transactions. */
  paidPaise: number;
  penaltyPaidPaise: number;
  state: InstallmentState;
  stateReason?: string;
  /** "opening": hapta still unpaid on the paper hisab, brought in by the opening import (sequence 0) */
  amountSource: "scheme" | "member" | "override" | "revision" | "opening";
  /**
   * Brought-in unpaid hapta that the paper savings already include: when it is paid it only adds
   * to cash (Cr opening equity) — it is not added to the member's savings again.
   */
  inSavings?: boolean;
  /** hapta shares this installment was generated for (amountPaise already includes them). Default 1. */
  shares?: number;
  history: { at: Date; by: Id; action: string; from?: unknown; to?: unknown; reason?: string }[];
}

/* ------------------------------------------------------------------ Money movement */

export type PaymentMethod = string; // validated against org settings

export type PaymentKind = "hapta" | "membership_fee" | "event" | "other_income";

export interface PaymentAllocation {
  installmentId: Id;
  amountPaise: number; // towards installment amount
  penaltyPaise: number; // towards late fee
}

export interface AttachmentRef {
  url: string;
  name: string;
  contentType: string;
  size: number;
}

export interface PaymentDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  kind: PaymentKind;
  memberId?: Id | null;
  payerName?: string;
  amountPaise: number;
  date: Date;
  method: PaymentMethod;
  reference?: string;
  /** Financial account receiving money. May be empty on a member's request until verified. */
  accountId?: Id | null;
  schemeId?: Id | null;
  allocations: PaymentAllocation[];
  /** true when allocations were computed by the system (recomputed at verification) */
  autoAllocated: boolean;
  eventName?: string;
  notes?: string;
  attachments?: AttachmentRef[];
  status: "pending" | "verified" | "rejected" | "reversed";
  source: "staff" | "member_request";
  /** a member's report made when nothing was due: they said it is hapta for the coming months */
  advance?: boolean;
  idempotencyKey: string;
  recordedBy: Id;
  verifiedBy?: Id;
  verifiedAt?: Date;
  rejectedReason?: string;
  transactionId?: Id;
  reversalTransactionId?: Id;
  reversalReason?: string;
  receiptId?: Id;
}

export interface DonationDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  donorName: string;
  memberId?: Id | null;
  donorPhone?: string;
  donorPan?: string;
  amountPaise: number;
  date: Date;
  method: string;
  reference?: string;
  accountId: Id;
  purpose?: string;
  eventName?: string;
  notes?: string;
  status: "pending" | "verified" | "rejected" | "reversed";
  idempotencyKey: string;
  recordedBy: Id;
  verifiedBy?: Id;
  verifiedAt?: Date;
  transactionId?: Id;
  reversalTransactionId?: Id;
  reversalReason?: string;
  receiptId?: Id;
}

export interface ExpenseDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  categoryKey: string;
  payeeName: string;
  description: string;
  amountPaise: number;
  date: Date;
  method: string;
  reference?: string;
  /** Account the money left from. Null when paid out of pocket (reimbursable). */
  accountId?: Id | null;
  paidBy: "organization" | "out_of_pocket";
  reimburseToMemberId?: Id | null;
  reimbursement?: { status: "pending" | "reimbursed"; transactionId?: Id; accountId?: Id; at?: Date };
  eventName?: string;
  attachments?: AttachmentRef[];
  status: "pending" | "approved" | "rejected" | "reversed";
  idempotencyKey: string;
  submittedBy: Id;
  approvedBy?: Id;
  approvedAt?: Date;
  rejectedBy?: Id;
  rejectionReason?: string;
  transactionId?: Id;
  reversalTransactionId?: Id;
  reversalReason?: string;
}

export interface FinancialAccountDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  name: string;
  type: "cash" | "bank" | "upi" | "other";
  bankName?: string;
  accountNumberLast4?: string;
  ifsc?: string;
  upiId?: string;
  openingBalancePaise: number;
  openingDate: Date;
  isActive: boolean;
  createdBy: Id;
}

export type TransactionType =
  | "opening_balance"
  | "hapta_collection"
  | "other_income"
  | "donation"
  | "expense"
  | "expense_reimbursement"
  | "transfer"
  | "loan_disbursement"
  | "loan_repayment"
  | "adjustment"
  | "reversal"
  | "interest_credit"
  | "withdrawal"
  | "member_opening"
  | "member_adjustment"
  | "fund_loan_given"
  | "fund_loan_payment"
  | "upad_advance_return"
  | "closing_distribution"
  | "member_joining"
  | "member_leaving";

export interface FinancialTransactionDoc {
  _id: Id;
  organizationId: Id;
  number: string; // TXN/2026-27/000001
  type: TransactionType;
  date: Date;
  amountPaise: number; // total debits (== total credits)
  description: string;
  memberId?: Id | null;
  eventName?: string;
  sourceType?: "payment" | "donation" | "expense" | "loan" | "loanRepayment" | "transfer" | "account" | "adjustment" | "interestRun" | "withdrawal" | "memberOpening" | "memberAdjustment" | "cashEntry" | "fundLoan" | "fundLoanPayment" | "settlement" | "joining" | "leaving";
  sourceId?: Id;
  reversalOf?: Id | null;
  reversedBy?: Id | null;
  reason?: string;
  /** Client-supplied key for directly-posted entries (transfers, adjustments) */
  idempotencyKey?: string;
  createdBy: Id;
  createdAt: Date;
}

export interface LedgerEntryDoc {
  _id: Id;
  organizationId: Id;
  transactionId: Id;
  date: Date;
  accountKey: string; // fa:<id> | income:hapta | expense:<cat> | asset:loans_receivable | ...
  financialAccountId?: Id | null;
  debitPaise: number;
  creditPaise: number;
  memberId?: Id | null;
  transactionType: TransactionType;
  /** For reversal entries: the type of the transaction being reversed (lets reports net it) */
  originalType?: TransactionType;
  createdAt: Date;
}

export interface ReceiptDoc {
  _id: Id;
  organizationId: Id;
  receiptNumber: string;
  sourceType: "payment" | "donation" | "loanRepayment" | "withdrawal" | "fundLoanPayment";
  sourceId: Id;
  memberId?: Id | null;
  payerName: string;
  amountPaise: number;
  date: Date;
  method: string;
  reference?: string;
  lines: { description: string; amountPaise: number }[];
  issuedBy: Id;
  issuedAt: Date;
  status: "valid" | "cancelled";
}

/* ------------------------------------------------------------------ Loans */

export type InterestMethod = "simple" | "compound" | "flat" | "reducing_balance";

export interface LoanScheduleRow {
  sequence: number;
  dueDate: Date;
  openingPrincipalPaise: number;
  principalDuePaise: number;
  interestDuePaise: number;
  totalDuePaise: number;
  principalPaidPaise: number;
  interestPaidPaise: number;
  penaltyPaise: number;
  penaltyPaidPaise: number;
  status: "upcoming" | "due" | "partially_paid" | "paid" | "overdue" | "waived";
  /** Annual rate used to compute this row's interest */
  rateApplied: string;
}

export interface LoanDoc extends Timestamps {
  _id: Id;
  organizationId: Id;
  loanNumber: string;
  memberId: Id;
  purpose?: string;
  requestedPaise: number;
  approvedPaise?: number | null;
  principalPaise?: number | null; // disbursed
  interestMethod: InterestMethod;
  /** Annual nominal rate as a decimal string, e.g. "12" or "10.5" */
  annualRate: string;
  rateInput: { value: string; period: "annual" | "monthly" };
  compoundingPerYear?: number | null;
  dayCount: "actual_365" | "actual_360" | "30_360";
  tenure: number; // number of repayments
  repaymentFrequency: "weekly" | "biweekly" | "monthly" | "quarterly";
  firstDueDate?: Date | null;
  disbursedOn?: Date | null;
  disbursementAccountId?: Id | null;
  graceDays: number;
  lateFee: LateFeeRule;
  allocationOrder: ("penalty" | "interest" | "principal")[];
  prepaymentMode: "reduce_tenure" | "reduce_emi";
  status: "applied" | "approved" | "rejected" | "active" | "closed";
  /** Every rate that has applied to this loan; historical periods keep their rate. */
  rateHistory: { annualRate: string; effectiveFrom: Date; setBy: Id; at: Date; reason?: string }[];
  schedule: LoanScheduleRow[];
  outstandingPrincipalPaise: number;
  totalInterestPaidPaise: number;
  totalPenaltyPaidPaise: number;
  totalPrincipalPaidPaise: number;
  rejectionReason?: string;
  appliedBy: Id;
  approvedBy?: Id;
  approvedAt?: Date;
  disbursedBy?: Id;
  closedAt?: Date;
  disbursementTransactionId?: Id;
  notes?: string;
}

export interface LoanRepaymentDoc {
  _id: Id;
  organizationId: Id;
  loanId: Id;
  memberId: Id;
  amountPaise: number;
  principalPaise: number;
  interestPaise: number;
  penaltyPaise: number;
  date: Date;
  method: string;
  reference?: string;
  accountId: Id;
  kind: "installment" | "prepayment" | "closure";
  allocations: { sequence: number; principalPaise: number; interestPaise: number; penaltyPaise: number }[];
  idempotencyKey: string;
  status: "verified" | "reversed";
  transactionId: Id;
  receiptId?: Id;
  recordedBy: Id;
  createdAt: Date;
}

export interface InterestCalculationDoc {
  _id: Id;
  organizationId: Id;
  subjectType: "loan" | "scheme";
  subjectId: Id;
  method: InterestMethod;
  annualRate: string;
  principalPaise: number;
  periodStart: Date;
  periodEnd: Date;
  days?: number;
  periods?: number;
  dayCount?: string;
  compoundingPerYear?: number | null;
  interestPaise: number;
  purpose: "schedule" | "closure_quote" | "accrual" | "prepayment_reschedule";
  details?: Record<string, unknown>;
  createdBy?: Id;
  createdAt: Date;
}

/* ------------------------------------------------------------------ Misc */

export interface NotificationDoc {
  _id: Id;
  /** null: about the person's own Personal Hisab (a reminder, a budget alert) — no Mandal involved */
  organizationId: Id | null;
  userId: Id;
  type: string;
  title: string;
  body: string;
  link?: string;
  dedupeKey: string; // unique per (userId, dedupeKey)
  readAt?: Date | null;
  createdAt: Date;
  /** When it was sent as a phone push (null/absent = not yet). */
  pushedAt?: Date | null;
  /**
   * What happened and its details (notification-copy.ts). When set, the title and body are
   * written in the reader's language each time; `title` / `body` keep the English for anything else.
   */
  copy?: { key: string; params: Record<string, string | number | null | undefined> };
}

/** A phone (iOS / Android app) that receives push notifications for a user. */
export interface PushDeviceDoc {
  _id: Id;
  userId: Id;
  /** Firebase Cloud Messaging registration token — unique per app install. */
  token: string;
  platform: "ios" | "android";
  /** The sign-in session on that phone: signing out there stops its pushes. */
  sessionId?: Id | null;
  /** The app on that phone rings Personal Hisab reminders itself (push.service LOCAL_REMINDER_TYPES are not pushed to it). */
  localReminders?: boolean;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface AuditLogDoc {
  _id: Id;
  organizationId?: Id | null;
  actorId?: Id | null;
  action: string;
  entityType: string;
  entityId?: Id | string | null;
  before?: unknown;
  after?: unknown;
  reason?: string;
  ip?: string;
  createdAt: Date;
}

export interface CounterDoc {
  _id: string; // `${orgId}:${name}`
  seq: number;
}

/* ------------------------------------------------------------------ Loans from the Mandal fund */

/**
 * A member borrows cash from the Mandal fund. Each month from the month after it is given,
 * interest is due on the amount still outstanding at the end of the previous month.
 * Unpaid interest simply carries forward (no penalty, no interest on interest).
 * The principal can be returned in part or in full at any time.
 */
export interface FundLoanDoc {
  _id: Id;
  organizationId: Id;
  number: string; // UPAD/2026-27/000001
  memberId: Id;
  principalPaise: number; // amount given
  outstandingPaise: number; // principal still to be returned
  monthlyRate: string; // % per month, e.g. "10"
  date: Date; // given on
  firstInterestMonth: string; // YYYY-MM (month after `date`; by days: the cycle `date` falls in)
  /** "days": interest by the day on the Mandal's cycle of hapta due dates (upad-cycle.ts). Absent = whole months. */
  interestBy?: "days";
  /** Compulsory monthly installments, fixed when the upad is given (absent = return any time). */
  installmentPlan?: UpadInstallmentPlan | null;
  accountId: Id;
  note?: string;
  /** the member who stands guarantor; `by`: the admin who put them down (absent: they agreed in the app) */
  guarantor?: { memberId: Id; at: Date; by?: Id } | null;
  status: "active" | "closed" | "cancelled";
  closedAt?: Date | null;
  cancelReason?: string;
  idempotencyKey: string;
  transactionId: Id;
  createdBy: Id;
  createdAt: Date;
  updatedAt: Date;
}

/** An upad returned in equal monthly installments: `amountPaise` a month from `firstMonth` (the last one is what's left). */
export interface UpadInstallmentPlan {
  count: number;
  amountPaise: number;
  firstMonth: string; // YYYY-MM
  /** started on a running upad: the installments repay this (what was outstanding then), not the whole upad */
  basePaise?: number;
  /** principal already returned when the plan started (not counted towards the installments) */
  returnedBeforePaise?: number;
  startedAt?: Date;
}

/** One month's interest charge on a fund loan — unique (org, loan, period). */
export interface FundLoanDueDoc {
  _id: Id;
  organizationId: Id;
  loanId: Id;
  memberId: Id;
  period: string; // YYYY-MM
  dueDate: Date;
  principalBasisPaise: number; // outstanding at the end of the previous month (by days: on the first day charged)
  /** by-days upads: days charged out of the cycle's days (only stored for a part cycle) */
  days?: number;
  cycleDays?: number;
  monthlyRate: string;
  /** what has to be paid: the month's interest less anything waived */
  interestPaise: number;
  paidPaise: number;
  /** let off when the interest was collected as a round amount (₹1,052.80 → ₹1,050); already taken off interestPaise */
  waivedPaise?: number;
  /**
   * Brought forward from a paper hisab where this interest was already added to members' savings:
   * when it is paid it only adds to cash (Cr opening equity) — it is not shared out again.
   */
  inSavings?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Interest let off with a payment, month by month: put back when the payment is reversed. */
export interface InterestWaiver {
  dueId: Id;
  loanId: Id;
  period: string;
  amountPaise: number;
}

export interface FundLoanPaymentDoc {
  _id: Id;
  organizationId: Id;
  loanId: Id;
  memberId: Id;
  date: Date;
  interestPaise: number;
  principalPaise: number;
  /** how the interest part was applied, oldest month first */
  allocations: { dueId: Id; period: string; amountPaise: number }[];
  /** how the interest was shared among members */
  shares: { memberId: Id; amountPaise: number; ledgerEntryId: Id }[];
  accountId: Id;
  note?: string;
  status: "valid" | "reversed";
  reversalReason?: string;
  reversalTransactionId?: Id;
  /** null when the interest was paid from the member's advance (no money changed hands) */
  receiptId: Id | null;
  transactionId: Id;
  idempotencyKey: string;
  recordedBy: Id;
  createdAt: Date;
  /** Part of one payment covering several upads (UpadInterestPaymentDoc): reversed together. */
  groupId?: Id | null;
  /** Interest paid beyond what was due, kept as the member's upad advance. */
  advanceAddedPaise?: number;
  /** Interest waived on this upad to collect a round amount. */
  waivedPaise?: number;
  /** what was waived (a payment for several upads keeps it on its UpadInterestPaymentDoc) */
  waivers?: InterestWaiver[];
}

/**
 * One interest payment for a member, covering all their upads (oldest month first), or the
 * automatic use of their advance when new interest falls due. Each upad it touched has its own
 * FundLoanPaymentDoc (groupId = this id); they share one ledger transaction and one receipt.
 */
export interface UpadInterestPaymentDoc {
  _id: Id;
  organizationId: Id;
  memberId: Id;
  /** "payment": money received · "advance": the member's advance used for interest */
  kind: "payment" | "advance";
  date: Date;
  /** money received (0 for kind "advance") */
  amountPaise: number;
  /** interest settled on the upads, from the money and the advance */
  interestPaise: number;
  advanceUsedPaise: number;
  advanceAddedPaise: number;
  /** interest waived to collect a round amount */
  waivedPaise?: number;
  waivers?: InterestWaiver[];
  loanPaymentIds: Id[];
  accountId: Id | null;
  method?: string;
  reference?: string;
  note?: string;
  status: "valid" | "reversed";
  reversalReason?: string;
  reversalTransactionId?: Id;
  receiptId: Id | null;
  transactionId: Id;
  idempotencyKey: string;
  recordedBy: Id;
  createdAt: Date;
}

/** A member's request for upad, approved (→ a FundLoanDoc) or rejected by an admin. */
/** A member asked to stand guarantor for someone's upad. */
export interface UpadGuarantorAsk {
  memberId: Id;
  status: "asked" | "agreed" | "declined";
  askedAt: Date;
  answeredAt?: Date;
  /** an admin noted the answer of someone without a login */
  notedBy?: Id;
}

export interface UpadRequestDoc {
  _id: Id;
  organizationId: Id;
  memberId: Id;
  requestedBy: Id | null; // user; null when asked from the member's private hisab link
  via?: "link";
  amountPaise: number;
  purpose?: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  /** Mandal cash available when the request was made (shown to the admin) */
  availableAtRequestPaise: number;
  decisionReason?: string;
  decidedBy?: Id | null;
  decidedAt?: Date | null;
  loanId?: Id | null;
  /** the member who stands guarantor, and what they answered */
  guarantor?: UpadGuarantorAsk | null;
  /** its place among the waiting requests (earlier = first); absent: when it was asked (upad-queue.service) */
  queueAt?: Date;
  /** put earlier by an admin (the latest time) */
  moved?: { from: number; to: number; reason: string; byName: string; at: Date };
  /** each time someone went ahead of it, and why */
  passedBy?: { at: Date; reason: string; byName: string }[];
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A Mandal meet-up the admin announced to every member. */
export interface MeetingDoc {
  _id: Id;
  organizationId: Id;
  /** calendar day (UTC midnight) */
  date: Date;
  /** "HH:mm", 24-hour, in the Mandal's timezone */
  time: string;
  place: string;
  /** anything else happening that day */
  events?: string;
  status: "scheduled" | "cancelled";
  cancelReason?: string;
  cancelledAt?: Date;
  /** who came and who didn't, one entry per member marked (nobody marked: not taken) */
  attendance?: { memberId: Id; here: boolean; by: Id; at: Date }[];
  /** what happened at the meeting (written after it) */
  minutes?: string;
  /** what was decided, one line each ("Kiran gets ₹50,000 upad from next month") */
  decisions?: string[];
  /** photos of the meeting / of the paper register, stored in Vercel Blob */
  photos?: { url: string; uploadedAt: Date }[];
  minutesBy?: Id;
  minutesAt?: Date;
  createdBy: Id;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A question put to the Mandal's members (services/poll.service.ts). */
export interface PollDoc {
  _id: Id;
  organizationId: Id;
  question: string;
  details?: string;
  /** null: Yes (0) / No (1) */
  options: string[] | null;
  secret: boolean;
  /** the last day to vote (UTC midnight) */
  endsOn: Date;
  status: "open" | "closed" | "cancelled";
  /** open voting: one per member. Always empty when secret. */
  votes: { memberId: Id; option: number; at: Date; by: Id; /** entered by an admin, for a member without the app */ entered?: boolean }[];
  /** secret voting: who has voted and the totals, never who chose what */
  voted: Id[];
  counts: number[];
  /** how many could vote when it closed */
  eligible?: number;
  cancelReason?: string;
  closedAt?: Date;
  closedBy?: Id;
  createdBy: Id;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A member reports paying upad interest / returning upad; an admin verifies (→ FundLoanPaymentDoc) or rejects. */
export interface UpadPaymentClaimDoc {
  _id: Id;
  organizationId: Id;
  memberId: Id;
  /** null: interest for all the member's upads at once */
  loanId: Id | null;
  interestPaise: number;
  principalPaise: number;
  date: Date;
  method: string;
  reference?: string;
  notes?: string;
  status: "pending" | "verified" | "rejected";
  rejectedReason?: string;
  paymentId?: Id | null;
  decidedBy?: Id | null;
  decidedAt?: Date | null;
  submittedBy: Id;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

/* ================================================================ Personal Hisab
 * A person's own money book: belongs to one user only (userId), never to a Mandal.
 * No organizationId on purpose — no Mandal admin, manager or platform screen can reach it.
 */

export type PersonalWalletKind = "cash" | "bank" | "upi" | "card" | "other";

/** Which UPI app a "upi" wallet is: only a label for the icon and for matching scanned screenshots. */
export const UPI_APPS = ["phonepe", "gpay", "paytm", "bhim", "amazonpay", "other"] as const;
export type UpiApp = (typeof UPI_APPS)[number];

/** Where the money sits: cash in hand, a bank account, a UPI wallet … */
export interface PersonalWalletDoc extends Timestamps {
  _id: Id;
  userId: Id;
  name: string;
  kind: PersonalWalletKind;
  /** kind "upi" only: the app (PhonePe, GPay …). Absent/null = not said. */
  upiApp?: UpiApp | null;
  /** set on the starter wallets so the app can show them in the person's language (cleared on rename) */
  key?: string;
  /** money already in it when the person started */
  openingBalancePaise: number;
  isArchived: boolean;
  /** a savings goal ("Diwali 2027: ₹50,000 by October"): money moved into this wallet counts towards it */
  goal?: { targetPaise: number; by?: Date | null } | null;
}

export type PersonalCategoryKind = "expense" | "income";

export interface PersonalCategoryDoc extends Timestamps {
  _id: Id;
  userId: Id;
  kind: PersonalCategoryKind;
  name: string;
  /** set on the starter categories so the app can show them in the person's language (cleared on rename) */
  key?: string;
  /** colour (lib/tones in the app) */
  tone: string;
  /** icon name from the app's icon set (e.g. "utensils"); absent = the app picks one from the name */
  icon?: string;
  /** monthly spending limit for an expense category; null/absent = no budget */
  monthlyBudgetPaise?: number | null;
  isArchived: boolean;
}

/**
 * expense / income count in spending / income. transfer moves between the person's wallets.
 * in / out move money without being income or spending: upad received, savings withdrawn,
 * hapta put into one's own Mandal savings, upad repaid (only made by the Mandal sync).
 */
export type PersonalEntryType = "expense" | "income" | "transfer" | "in" | "out";

export interface PersonalEntryDoc extends Timestamps {
  _id: Id;
  userId: Id;
  type: PersonalEntryType;
  amountPaise: number;
  /** calendar day (UTC midnight) */
  date: Date;
  walletId: Id;
  /** transfer only: the wallet the money went to */
  toWalletId?: Id | null;
  /** expense / income only */
  categoryId?: Id | null;
  note?: string;
  idempotencyKey: string;
  /** who added it (a family book has several people; missing = the book's owner) */
  addedBy?: Id | null;
  /** the bill (photo or PDF) kept with this entry — see PersonalBillDoc */
  bill?: PersonalBillRef | null;
  /** made by an udhar entry that named a wallet (money in / out, not income or spending): changed only on the Udhar page */
  udhar?: { personId: Id; lineId: Id } | null;
  /** made by the Mandal sync from one of the Mandal's transactions (read-only except wallet and note) */
  source?: {
    organizationId: Id;
    transactionId: Id;
    /** the Mandal transaction type (hapta_collection, fund_loan_given …) */
    kind: string;
    /** "spend": the part that is real spending (interest, fees); "main": the rest */
    part: "main" | "spend";
  };
}

/**
 * Personal Hisab: an extra book ("Office", "Shop" …) besides the person's main one. Its wallets,
 * categories, entries and reminders carry the book's _id as their `userId` (the main book's carry
 * the person's own id), so every Personal Hisab query is scoped to one book without changing.
 * The book's own settings (budget, alerts, defaults) live here, under the same names as on UserDoc.
 */
export interface PersonalBookDoc extends Timestamps {
  _id: Id;
  /** the person it belongs to */
  userId: Id;
  name: string;
  /** a family book: shared by inviting people (services/personal-family.service) */
  sharedAt?: Date | null;
  /** the people who joined it (the owner is `userId`, not in here) */
  members?: { userId: Id; joinedAt: Date }[];
  /** people who were in it: their entries stay, with their name */
  past?: { userId: Id; name: string }[];
  invite?: { code: string; expiresAt: Date } | null;
  personalSetupAt?: Date;
  personalMonthlyBudgetPaise?: number | null;
  personalBudgetAlerts?: boolean;
  /** "You can spend today": the day of the month the salary comes (0 = no fixed day: planned to the end of the month; null / absent = not set up) */
  personalSalaryDay?: number | null;
  personalDefaults?: { walletId?: Id | null; expenseCategoryId?: Id | null; incomeCategoryId?: Id | null } | null;
}

/** What an entry keeps about its bill (the file itself is only reachable through the API). */
export interface PersonalBillRef {
  billId: Id;
  name: string;
  contentType: string;
  size: number;
}

/** What was read off a bill, offered to the person to check before saving. */
export interface PersonalBillReading {
  isBill: boolean;
  amountPaise: number | null;
  /** YYYY-MM-DD */
  date: string | null;
  merchant: string | null;
  type: "expense" | "income";
  categoryId: Id | null;
  walletKind: "cash" | "upi" | "card" | "bank" | null;
  /** A UPI screenshot: which app it came from, if it shows. */
  upiApp?: UpiApp | null;
}

/**
 * Personal Hisab: a bill photo / PDF the person scanned (max 5 MB, a few a month). Stored in
 * Vercel Blob under an unguessable path, never handed to the browser directly — the app fetches
 * it through the API, which checks the owner. A bill never saved with an entry is removed by the
 * daily job; a removed bill keeps its record (without the file) so the monthly count stays right.
 */
export interface PersonalBillDoc extends Timestamps {
  _id: Id;
  userId: Id;
  /** India-time month it was scanned in (YYYY-MM) — what the monthly limit counts */
  month: string;
  /** null once the file has been deleted */
  url: string | null;
  name: string;
  contentType: string;
  size: number;
  entryId: Id | null;
  reading: PersonalBillReading | null;
  /** the reading failed on our side (not the bill's fault): doesn't count towards the limit */
  notCounted?: boolean;
  deletedAt?: Date | null;
}

export type ReminderRepeat = "once" | "weekly" | "monthly" | "yearly";

/**
 * Personal Hisab: "pay house rent to the owner on the 5th" — a push just before the time the
 * person picked. Belongs to one user only, like the rest of Personal Hisab.
 */
/** Household hisab: milk, newspaper, maid, water … taken day by day, paid once a month (see lib/household). */
export interface PersonalHouseholdDoc extends Timestamps {
  _id: Id;
  /** the book (main book = the person's own id) */
  userId: Id;
  name: string;
  kind: "milk" | "newspaper" | "maid" | "water" | "other";
  unit: "litre" | "packet" | "paper" | "can" | "visit" | "piece";
  pricing: "unit" | "month";
  qty: number;
  ratePaise: number;
  cutPerLeavePaise: number;
  offDays: number[];
  /** calendar day (UTC midnight) counting starts */
  startDate: Date;
  /** days that differ from usual: "YYYY-MM-DD" → quantity */
  days: Record<string, number>;
  /** months paid: "YYYY-MM" → the spending entry made for it */
  paid: Record<string, { entryId: Id; amountPaise: number; date: Date }>;
  categoryId: Id | null;
  walletId: Id | null;
  isArchived: boolean;
}

/** Udhar: money given to or got from one person, outside the wallets (like a khata). */
export interface PersonalUdharDoc extends Timestamps {
  _id: Id;
  /** the book (main book = the person's own id) */
  userId: Id;
  name: string;
  phone: string | null;
  /** "gave": they owe you more. "got": you owe them more (or they paid back). */
  /** walletId: the wallet the money left or came into (its money in / out entry is entryId); null = kept outside the wallets */
  lines: { _id: Id; type: "gave" | "got"; amountPaise: number; date: Date; note: string | null; walletId?: Id | null; entryId?: Id | null; createdAt: Date }[];
  /** the day to ask (or to pay back) */
  remindOn: Date | null;
  isArchived: boolean;
}

/** A loan from a bank, finance company or jeweller (personal-loans.service). */
export interface PersonalLoanDoc extends Timestamps {
  _id: Id;
  /** the book (main book = the person's own id) */
  userId: Id;
  name: string;
  kind: "home" | "vehicle" | "gold" | "personal" | "education" | "business" | "other";
  /** left to pay on `asOf` */
  leftPaise: number;
  asOf: Date;
  /** % a year */
  rate: number;
  /** null: only the interest each month */
  emiPaise: number | null;
  dueDay: number;
  categoryId: Id | null;
  walletId: Id | null;
  /** EMIs noted as spending: "YYYY-MM" → the entry */
  paid: Record<string, { entryId: Id; amountPaise: number; date: Date }>;
  /** paid over and above the EMI; entryId null = not noted in the spending */
  extras: { _id: Id; amountPaise: number; date: Date; entryId: Id | null }[];
}

/** An occasion's budget (Diwali, a wedding, a trip): spending between two days, against last time. */
export interface PersonalOccasionDoc extends Timestamps {
  _id: Id;
  /** the book (main book = the person's own id) */
  userId: Id;
  name: string;
  kind: "diwali" | "navratri" | "uttarayan" | "wedding" | "trip" | "school" | "other";
  from: Date;
  to: Date;
  budgetPaise: number;
  /** only these spending categories count; empty = all spending */
  categoryIds: Id[];
  /** the same occasion last time, to compare with (null = a year before from–to) */
  compareFrom: Date | null;
  compareTo: Date | null;
}

export interface PersonalReminderDoc extends Timestamps {
  _id: Id;
  userId: Id;
  /** "pay": rent, bills (marking it paid records spending). "receive": money someone promised to give (marking it received records income). Missing = "pay". */
  kind?: "pay" | "receive";
  title: string;
  note?: string;
  /** "receive": who will give the money, and their number to call */
  person?: string;
  phone?: string;
  /** what's usually paid; "Mark paid" records it as spending */
  amountPaise?: number | null;
  categoryId?: Id | null;
  walletId?: Id | null;
  repeat: ReminderRepeat;
  /** the next time it's due: calendar day (UTC midnight) + "HH:mm" in India time */
  dueDate: Date;
  time: string;
  /** the day of the month (or year) it repeats on, so 31 Jan → 28 Feb → 31 Mar */
  anchorDay: number;
  /** how long before the due time to push (0 = at the time) */
  remindBeforeMinutes: number;
  /** the moment the push goes out (UTC) */
  remindAt: Date;
  /** the dueDate the push was already sent for (null = not yet) */
  notifiedFor?: Date | null;
  /** false once a one-time reminder is paid (or the person turns it off) */
  isActive: boolean;
  lastPaidDate?: Date | null;
}
