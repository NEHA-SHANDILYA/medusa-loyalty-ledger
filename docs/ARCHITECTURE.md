# Architecture

This doc explains *how* the plugin works and *why* it is shaped this way. Requirements live in [PRD.md](PRD.md). Names marked "verify" have not been checked against the pinned Medusa version yet.

## 1. Components

```mermaid
flowchart LR
  subgraph Medusa["Medusa v2 application"]
    direction TB
    CORE["Core flows<br/>(order, payment, cart)"]
    EB["Event Module<br/>(Redis event bus)"]
    WE["Workflow Engine<br/>(Redis)"]
    LOCK["Locking Module<br/>(Redis / Postgres provider)"]

    subgraph Plugin["medusa-loyalty-ledger (this plugin)"]
      SUB["Subscribers<br/>order.placed · order.canceled · payment.refunded"]
      WF["Workflows<br/>earn · redeem · reconcileOrder · adjust"]
      JOBS["Scheduled jobs<br/>expire · notify-expiring · tiers · reconcile"]
      API["API routes<br/>/store/customers/me/loyalty/*<br/>/admin/loyalty/*"]
      RULES["Rules evaluator<br/>(json-rules-engine)"]
      MOD["loyalty_ledger module<br/>LedgerService (posting, lots, locks)"]
    end

    subgraph Official["@medusajs/loyalty-plugin"]
      SC["Store Credit Module<br/>+ credit / debit workflows"]
      CHK["Checkout credit lines"]
    end
  end

  PG[("PostgreSQL 16<br/>ll_* tables + Medusa tables")]
  RD[("Redis 7")]

  CORE -- emits --> EB --> SUB --> WF
  API --> WF
  JOBS --> WF
  WF --> RULES
  WF --> MOD --> PG
  WF -- redeem: credit --> SC --> PG
  SC --> CHK
  EB --- RD
  WE --- RD
  LOCK --- RD
```

**Boundaries**
- `loyalty_ledger` **module**: owns all `ll_*` tables. It is the only code allowed to write postings. It exposes a small service API (`postEntry`, `debitWithLots`, `applyOrderTarget`, `expireLots`, `getBalance`). Medusa module isolation means other modules reach it only through its service or Query/links.
- **Workflows** orchestrate: read order data with Query, call the rules evaluator (pure), call one ledger method per step, call the official store-credit workflows, emit events.
- **Rules evaluator**: pure function `(facts, ruleSet) → { points, matched }`. No I/O, so it is easy to unit-test and to replay.
- **Official plugin**: we call its workflows. We never write its tables directly.

## 2. Sequence: earn on order placed

```mermaid
sequenceDiagram
  autonumber
  participant O as Medusa core (completeCart)
  participant EB as Event bus (Redis)
  participant S as order-placed subscriber
  participant W as earnPointsForOrderWorkflow
  participant R as Rules evaluator
  participant L as LedgerService (1 DB tx)
  participant DB as Postgres

  O->>EB: emit order.placed {id}
  EB->>S: deliver (at least once)
  S->>W: run(input {order_id}, context.transactionId = earn:order:{id})
  alt execution already stored (idempotent option)
    W-->>S: return previous result (no-op)
  end
  W->>DB: useQueryGraphStep(order + customer + items)
  W->>R: evaluate(facts at order.created_at, tier)
  R-->>W: { gross_points, rule_version_ids }
  W->>L: postEarn(order, gross_points)
  L->>DB: BEGIN
  L->>DB: INSERT ll_order_state ... ON CONFLICT DO NOTHING
  L->>DB: SELECT ... FROM ll_order_state WHERE order_id=$1 FOR UPDATE
  L->>DB: SELECT ... FROM ll_account WHERE id=$acc FOR UPDATE
  Note over L: target = gross × (basis − refunded) / basis
  L->>DB: INSERT ll_journal_entry (key earn:order:{id}) ON CONFLICT DO NOTHING RETURNING id
  alt conflict (duplicate)
    L->>DB: ROLLBACK, then return existing entry
  else new
    L->>DB: INSERT postings (+N customer, −N system:issued)
    L->>DB: INSERT ll_lot (N, expires_at)
    L->>DB: UPDATE ll_account SET balance = balance + N, version = version + 1
    L->>DB: UPDATE ll_order_state SET gross_points, net_points, earn_entry_id
    L->>DB: COMMIT
  end
  W->>W: recomputeTierStep
  W->>EB: emitEventStep loyalty.points_earned (released after the workflow succeeds)
```

## 3. Sequence: redeem points to store credit (saga)

```mermaid
sequenceDiagram
  autonumber
  participant C as Shopper app
  participant A as POST /store/customers/me/loyalty/redemptions
  participant W as redeemPointsWorkflow
  participant L as LedgerService
  participant SC as Official store credit workflows
  participant DB as Postgres

  C->>A: {points: 1000, currency_code: "inr"} + Idempotency-Key: k1
  A->>W: run(transactionId = redeem:{cus}:{k1})
  W->>L: claimRedemption(k1, hash(body))
  alt same key, same hash
    L-->>A: existing redemption → 200
  else same key, different hash
    L-->>A: 409 Conflict
  end
  W->>W: evaluateBurnRules → credit 100.00 INR
  W->>SC: createStoreCreditAccountsWorkflow (if missing)
  W->>L: debitWithLots(account, 1000)
  L->>DB: BEGIN; SELECT ll_account FOR UPDATE
  L->>DB: SELECT open lots WHERE expires_at > now() ORDER BY expires_at NULLS LAST, created_at
  L->>DB: INSERT REDEEM entry, postings (−1000 customer, +1000 system:redeemed), allocations, UPDATE lots and balance
  L->>DB: COMMIT
  W->>SC: creditStoreCreditAccountWorkflow (reference loyalty_redemption, reference_id llred_…)
  alt store credit fails
    SC--xW: error
    W->>L: compensate debit: post compensation entry, restore allocations to the same lots
    W->>L: mark redemption failed
    A-->>C: 502 {redemption_id, status: failed} (retry with same key allowed)
  else ok
    W->>L: completeRedemption
    A-->>C: 201 {redemption, store_credit_account_id}
  end
```

## 4. Sequence: refund or cancel (target-state reversal)

```mermaid
sequenceDiagram
  autonumber
  participant EB as Event bus
  participant S as payment-refunded / order-canceled subscriber
  participant W as reconcileOrderPointsWorkflow
  participant L as LedgerService (1 DB tx)
  participant DB as Postgres

  EB->>S: payment.refunded {id: pay_…}
  S->>W: run(order resolved via Query: payment → payment_collection → order; verify path)
  W->>DB: Query order totals, sum(refunds), status
  W->>L: applyOrderTarget(order_id, refunded_total, canceled)
  L->>DB: BEGIN; INSERT ll_order_state ON CONFLICT DO NOTHING; SELECT ... FOR UPDATE
  L->>L: refunded = max(stored, incoming); canceled |= incoming
  alt gross_points IS NULL (earn not processed yet)
    L->>DB: UPDATE state; COMMIT (earn will post net later)
  else earned
    L->>L: target = canceled ? 0 : floor(gross × (basis − refunded)/basis)
    L->>L: delta = target − net_points
    alt delta >= 0 (stale or duplicate event)
      L->>DB: COMMIT (no entry)
    else delta < 0
      L->>DB: lock account; INSERT REVERSAL (key order:{id}:target:{target})
      L->>DB: clawback: order's lot first, then FIFO; apply negative_balance_policy
      L->>DB: UPDATE net_points = target; COMMIT
    end
  end
  W->>EB: loyalty.points_reversed
```

## 5. Why double-entry

A single-entry log ("customer +100") can tell you a customer's balance. It cannot answer the questions finance and on-call ask:

- *Where did these points come from, and where did they go?* With double-entry, every point moves **between two accounts**. Issuance is a debit to `system:issued`; redemption credits `system:redeemed`; expiry credits `system:expired`. The system accounts *are* the liability report: because everything sums to zero, outstanding points (the sum of customer balances) = −(sum of all system account balances), broken down by issued, redeemed, expired, adjusted and written off.
- *Is the data consistent?* `SUM(postings) = 0` per entry and globally is a cheap, mechanical check. Any bug that creates or destroys points (a missing posting, a double-applied update) breaks the sum, and the reconciler finds it.
- *How do I undo something?* Post the mirror entry. History is never rewritten, so audits and replays stay valid.

Cost: about 2× the rows of single-entry, plus a slightly more complex posting function. For points (low write volume per customer, high audit value) that is worth it.

### Sign convention
`ll_posting.amount` is a signed integer. A positive amount increases that account's balance. Customer accounts hold the shopper's points (positive = we owe points). System accounts mirror them and end up negative or positive accordingly.

| Entry | Customer account | System account |
| --- | --- | --- |
| EARN 100 | +100 | `system:issued` −100 |
| REDEEM 40 | −40 | `system:redeemed` +40 |
| EXPIRE 10 | −10 | `system:expired` +10 |
| REVERSAL 20 (refund) | −20 | `system:issued` +20 |
| ADJUST +15 (goodwill) | +15 | `system:adjustment` −15 |
| REVERSAL 20 with `write_off` policy, customer has only 5 left | −5 | `system:issued` +20, `system:writeoff` −15 (three postings, sum 0) |

## 6. Ledger invariants

| Id | Invariant | Enforced by | Verified by |
| --- | --- | --- | --- |
| I1 | Entry postings sum to 0 | `postEntry` asserts before insert | reconciler SQL `GROUP BY entry_id HAVING SUM <> 0` |
| I2 | All postings sum to 0 | follows from I1 | reconciler |
| I3 | `account.balance` = sum of its postings | balance updated in the same tx as postings, only by `postEntry` | reconciler (incremental from a checkpoint) |
| I4 | Customer balance (when ≥ 0) = open lot remaining | lots and allocations written in the same tx | reconciler, property tests |
| I5 | `0 ≤ remaining ≤ initial` | DB `CHECK` | DB |
| I6 | ≤ 1 EARN per order | `UNIQUE(idempotency_key)` with `earn:order:{id}` | DB |
| I7 | Completed redemption ↔ one REDEEM entry ↔ one store credit tx | saga + compensation | reconciler joins the official table on `reference_id` |
| I8 | Append-only | service has no update or delete path; trigger in M5 | trigger |

## 7. Idempotency key design

Two layers. The first is an optimization; the second is the guarantee.

1. **Workflow layer.** Run workflows with `context.transactionId = key`, and create them with `idempotent: true` + `retentionTime`. Medusa returns the stored execution instead of re-running it. Concurrent starts with the same id can throw `SkipExecutionError` ("Transaction already started"), which we treat as success. This depends on the workflow engine's storage, so it is **not** trusted for correctness.
2. **Database layer.** `ll_journal_entry.idempotency_key UNIQUE` and `ll_redemption.idempotency_key UNIQUE`. Inserts use `ON CONFLICT DO NOTHING RETURNING id`; on conflict, load and return the existing row.

| Operation | Key | Why it is stable |
| --- | --- | --- |
| Earn | `earn:order:{order_id}` | One earn per order, whatever the delivery count |
| Reversal | `order:{order_id}:target:{target_points}` | Target only goes down, so each target state is posted at most once |
| Expiry | `expire:lot:{lot_id}` | A lot expires once |
| Redemption | `redeem:{customer_id}:{Idempotency-Key}` + request hash | Client retries are safe; body mismatch → 409 |
| Adjustment | `adjust:{actor_id}:{Idempotency-Key}` | Double-submit in the admin is safe |
| Compensation | `comp:{entry_id}` | A step compensated twice (retry) posts one mirror |

Keys are **derived from business identity**, never random per attempt. A random UUID generated inside the subscriber would make every retry look new.

## 8. Locking strategy

**Principle: Postgres row locks for correctness; Redis locks only to reduce contention.**

| Resource | Lock | Held for | Why |
| --- | --- | --- | --- |
| `ll_account` row | `SELECT … FOR UPDATE` | one short tx (no network I/O inside) | Serializes check-then-write on the balance: redemption, expiry, clawback, adjust. Same approach as the official store-credit debit. |
| `ll_order_state` row | `SELECT … FOR UPDATE` after an `INSERT … ON CONFLICT DO NOTHING` | one tx | Makes earn and reversal for the same order commute (order of arrival doesn't matter) |
| Multiple accounts in one tx | lock in sorted id order | – | No deadlocks; system accounts are **never locked**: their `balance` is updated with `balance = balance + $n` (atomic, row-level write lock only) or derived on read to avoid a global hotspot (decided in M1, see below) |
| Redemption per customer | optional `acquireLockStep({ key: "loyalty:redeem:{customer_id}", timeout: 2, ttl: 10 })` | whole workflow | Fails fast on double clicks before doing work. If Redis is down, skip it; the DB lock still protects the balance. |

**Hot system accounts.** Every earn touches `system:issued`. Updating its cached balance on every entry would serialize all earns. Options, to decide in M1 with a benchmark:
- (a) Don't cache system balances; compute them by aggregate in the liability report (default).
- (b) Shard the system account (`system:issued:0..15`, pick by hash of the customer id).

**Lock order inside a transaction:** `ll_order_state` → customer `ll_account` → lots (sorted by id). Every code path follows this order.

**Isolation level:** READ COMMITTED (the Postgres default) plus explicit row locks. SERIALIZABLE was considered: it is simpler to reason about, but needs retry loops on serialization failures, and those are harder to explain and to test under k6. Revisit if property tests find anomalies.

**Timeouts:** `SET LOCAL lock_timeout = '2s'` in ledger transactions; on timeout the step fails and the workflow retries it (`maxRetries: 3` with backoff) or compensates.

## 9. Failure modes

| Failure | Effect | Recovery |
| --- | --- | --- |
| Redis down | Events not delivered; workflow engine and lock provider unavailable | Ledger stays correct (DB constraints). Reconciler backfills earn for orders missing `ll_order_state` once Medusa is healthy. Redemptions fail fast with 503. |
| Crash mid-workflow | Partial saga | Each step is atomic; workflow engine retries or compensates; the reconciler flags `pending` redemptions older than N minutes and finishes or compensates them |
| Postgres failover | In-flight txs roll back | Idempotent retry |
| Bad rule deployed | Over-issuance | Entries carry `rule_version_ids`; admin can bulk-reverse by rule version (M5 stretch) |

## 10. Code layout (target)

```
src/
  modules/loyalty-ledger/
    models/            DML: account, journal-entry, posting, lot, lot-allocation, order-state, redemption, rule, rule-version, tier, customer-tier
    service.ts         LedgerService extends MedusaService({...}) + posting methods
    ledger-types.ts    pure types + invariant helpers (exists as a sketch)
    rules/             evaluator wrapping json-rules-engine
    index.ts           Module("loyalty_ledger", { service })
  workflows/           earn-points-for-order.ts, redeem-points.ts, reconcile-order-points.ts, adjust-points.ts, steps/, hooks/
  subscribers/         order-placed.ts, order-canceled.ts, payment-refunded.ts
  jobs/                expire-points.ts, notify-expiring.ts, tier-maintenance.ts, reconcile-ledger.ts
  api/                 store/customers/me/loyalty/**, admin/loyalty/**, middlewares.ts
  links/               customer-loyalty-account.ts, order-loyalty-state.ts
```
