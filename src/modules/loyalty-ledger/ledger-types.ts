/**
 * Pure ledger types and invariant helpers (sketch).
 *
 * Framework-free on purpose: no Medusa or DB imports, so this file can be unit-
 * and property-tested in isolation. The DML models in ./models mirror these shapes (M1).
 * See docs/ARCHITECTURE.md §5–§7.
 */

export type AccountKind = "customer" | "system"

export type SystemAccountCode =
  | "system:issued"
  | "system:redeemed"
  | "system:expired"
  | "system:adjustment"
  | "system:writeoff"

export type EntryType = "earn" | "redeem" | "reversal" | "expire" | "adjust" | "compensation"

/** Integer points. Positive amount on a posting increases that account's balance. */
export type Points = number

export interface Account {
  id: string
  kind: AccountKind
  /** `customer:{customer_id}` or a SystemAccountCode */
  code: string
  customer_id: string | null
  /** Cached projection of SUM(postings.amount). Written only by the posting service. */
  balance: Points
  version: number
}

export interface PostingInput {
  account_id: string
  amount: Points
}

export interface JournalEntryInput {
  /** Derived from business identity, e.g. `earn:order:{order_id}`. Unique in the DB. */
  idempotency_key: string
  type: EntryType
  reference_type: "order" | "redemption" | "lot" | "admin"
  reference_id: string
  postings: PostingInput[]
  reverses_entry_id?: string | null
  rule_version_ids?: string[]
  tier_code?: string | null
  /** Business time (e.g. order.created_at). Distinct from created_at. */
  occurred_at: Date
  actor_id?: string | null
  note?: string | null
}

export interface Lot {
  id: string
  account_id: string
  source_entry_id: string
  points_initial: Points
  points_remaining: Points
  expires_at: Date | null
  created_at: Date
  status: "open" | "depleted" | "expired"
}

export interface LotAllocation {
  lot_id: string
  /** Positive = consumed by a debit; negative = restored by a compensation. */
  points: Points
}

export class LedgerInvariantError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = "LedgerInvariantError"
  }
}

function assertPoints(n: number, label: string): void {
  if (!Number.isSafeInteger(n)) {
    throw new LedgerInvariantError("NOT_INTEGER", `${label} must be a safe integer, got ${n}`)
  }
}

/**
 * I1: an entry must have ≥ 2 non-zero integer postings that sum to 0,
 * and touch at least two distinct accounts.
 */
export function assertBalanced(entry: Pick<JournalEntryInput, "idempotency_key" | "postings">): void {
  const { postings, idempotency_key } = entry
  if (!idempotency_key) {
    throw new LedgerInvariantError("NO_KEY", "idempotency_key is required")
  }
  if (postings.length < 2) {
    throw new LedgerInvariantError("TOO_FEW_POSTINGS", "an entry needs at least two postings")
  }
  let sum = 0
  for (const p of postings) {
    assertPoints(p.amount, "posting.amount")
    if (p.amount === 0) {
      throw new LedgerInvariantError("ZERO_POSTING", "posting amounts must be non-zero")
    }
    sum += p.amount
  }
  if (new Set(postings.map((p) => p.account_id)).size < 2) {
    throw new LedgerInvariantError("SINGLE_ACCOUNT", "an entry must move points between accounts")
  }
  if (sum !== 0) {
    throw new LedgerInvariantError("UNBALANCED", `postings sum to ${sum}, expected 0`)
  }
}

/** Earn: +N to the customer, −N to system:issued. */
export function earnPostings(customerAccountId: string, issuedAccountId: string, points: Points): PostingInput[] {
  assertPoints(points, "points")
  if (points <= 0) throw new LedgerInvariantError("NON_POSITIVE", "earn points must be > 0")
  return [
    { account_id: customerAccountId, amount: points },
    { account_id: issuedAccountId, amount: -points },
  ]
}

/** Mirror of an existing entry's postings (used for compensation and full reversal). */
export function mirrorPostings(postings: PostingInput[]): PostingInput[] {
  return postings.map((p) => ({ account_id: p.account_id, amount: -p.amount }))
}

/**
 * FIFO lot selection for a debit (redeem, expire, clawback).
 * Order: soonest expiry first (no expiry last), then oldest. Expired lots are skipped.
 * Must be called with lots read under the account's row lock.
 */
export function allocateFifo(lots: Lot[], points: Points, now: Date): { allocations: LotAllocation[]; shortfall: Points } {
  assertPoints(points, "points")
  if (points <= 0) throw new LedgerInvariantError("NON_POSITIVE", "debit points must be > 0")

  const usable = lots
    .filter((l) => l.status === "open" && l.points_remaining > 0 && (l.expires_at === null || l.expires_at > now))
    .sort((a, b) => {
      const ea = a.expires_at?.getTime() ?? Number.POSITIVE_INFINITY
      const eb = b.expires_at?.getTime() ?? Number.POSITIVE_INFINITY
      return ea !== eb ? ea - eb : a.created_at.getTime() - b.created_at.getTime()
    })

  const allocations: LotAllocation[] = []
  let left = points
  for (const lot of usable) {
    if (left === 0) break
    const take = Math.min(lot.points_remaining, left)
    allocations.push({ lot_id: lot.id, points: take })
    left -= take
  }
  return { allocations, shortfall: left }
}

/**
 * Target points for an order after refunds / cancellation (PRD §8.3).
 * Monotonic: refunded only grows, so the target only goes down.
 */
export function orderTargetPoints(args: {
  gross_points: Points
  basis_amount: number
  refunded_amount: number
  canceled: boolean
}): Points {
  const { gross_points, basis_amount, refunded_amount, canceled } = args
  if (canceled || basis_amount <= 0) return 0
  const remainingRatio = Math.max(0, basis_amount - refunded_amount) / basis_amount
  // NOTE: the real implementation uses MathBN for the currency amounts; this sketch uses numbers.
  return Math.floor(gross_points * remainingRatio)
}
