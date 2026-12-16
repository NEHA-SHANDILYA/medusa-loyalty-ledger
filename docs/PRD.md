# PRD: medusa-loyalty-ledger

| | |
| --- | --- |
| Status | Draft v0.1, design phase |
| Author | Neha Shandilya |
| Target | Medusa v2 (developed against 2.24.x; `@medusajs/loyalty-plugin` 2.24.2 needs Medusa ≥ 2.14.0) |
| License | MIT |

---

## 1. Problem

Commerce brands want points and tiers that customers can trust and that finance can audit. The simple design (a `points` integer per customer, incremented on `order.placed`) fails in production in predictable ways:

1. **Duplicate events.** Event buses deliver at least once. Medusa's Redis event bus retries failed subscribers when `jobOptions.attempts > 1`. With `balance = balance + n`, every retry is a double credit.
2. **Lost updates.** A read-modify-write on a balance column with no lock lets two concurrent writers overwrite each other.
3. **Refunds and cancellations** are ignored, or reversed with a guessed number of points.
4. **Out-of-order delivery.** A refund can be processed before the earn for the same order.
5. **Expiry** cannot be done with a single number. You need to know *which* points are old.
6. **No audit trail.** Support and finance cannot answer "why does this customer have 1,240 points?"

This plugin fixes all six by making an append-only, double-entry ledger the source of truth, with idempotency keys and database-level guarantees.

## 2. Users and personas

| Persona | Needs |
| --- | --- |
| **Shopper** | Sees their balance, tier, points expiring soon and history; redeems points for store credit; trusts the number. |
| **Store operator / marketer** | Configures earn and burn rules and tiers without a deploy; runs promotions (2x weekends, category bonuses); makes manual goodwill adjustments. |
| **Finance / ops** | Outstanding points liability, breakage (expired points), redemption totals, an audit trail per customer and per order. |
| **Developer integrating the plugin** | Clear workflows to call or hook into, typed service API, events to subscribe to (`loyalty.*`). |
| **On-call engineer** | Invariant checks, reconciliation report, safe retries, metrics. |

## 3. Goals and non-goals

### Goals
- G1. Correct by construction: ledger invariants are enforced in code and verified by a reconciliation job.
- G2. Exactly-once *effect* for earn, reversal, expiry and redemption, even with at-least-once delivery.
- G3. Configurable earn and burn rules (JSON) and tiers, versioned and auditable.
- G4. Integrate with the official Loyalty Plugin: burn points into store credit and let it handle checkout.
- G5. Readable code that a reviewer can follow line by line. Measured performance, published with k6 results.

### Non-goals (v1)
- Guest (non-registered) customer accounts. Guests do not earn; a future version could claim points by email.
- Cart-level "pay with points" as its own payment method or promotion. We redeem to store credit instead (see §4).
- Multi-currency points pools. One points currency per store. Conversion to store credit happens in the cart's currency.
- Coalition or partner points, points transfer between customers, gifting.
- Full admin dashboard UI. An optional customer-page widget is a stretch goal in M5.
- Fraud scoring.

## 4. Prior art & differentiation

### 4.1 Official `@medusajs/loyalty-plugin` (packages/plugins/loyalty, branch `develop`)
What it is, verified against the source:
- Package `@medusajs/loyalty-plugin` (MIT), version 2.24.2. Not registered by default; added to `plugins` in `medusa-config.ts`, Medusa ≥ 2.14.0.
- Two modules: **Loyalty Module** (`"loyalty"`), which holds gift cards, and **Store Credit Module** (`"store_credit"`), which holds `store_credit_account` and `store_credit_account_transaction`.
- Store credit is a **single-entry transaction log**: each row is `type: credit | debit` with an `amount`, `reference` and `reference_id`. Balance is computed with `SUM(CASE ...)`. Debits take a `SELECT ... FOR UPDATE` row lock on the account, in sorted order to avoid deadlocks, before checking the balance.
- Workflows include `creditStoreCreditAccountWorkflow`, `debitStoreCreditAccountWorkflow`, `createStoreCreditAccountsWorkflow`, and cart workflows that apply gift cards or store credit as credit lines (`POST /store/carts/:id/store-credits`).
- Step compensation **deletes** the created transactions (`creditAccountStep` compensates with `deleteTransactions`).
- **No points, tiers, earn rules, expiry or order-event earning.**

**How we complement it:** this plugin owns *points*. On redemption it converts points into a currency amount and calls the official store-credit workflow to credit the customer's store credit account (reference `loyalty_redemption`, `reference_id = ll_redemption.id`). Checkout, credit lines and refunding credit lines stay with the official plugin. We do not fork it or duplicate its tables.

**Where we go further on the same problem (ledger correctness):**

| Concern | Official store credit | This plugin |
| --- | --- | --- |
| Entry model | Single-entry, credit/debit rows per account | Double-entry: every entry has ≥ 2 postings summing to 0 across customer and system accounts |
| Idempotency | No unique constraint on `reference`/`reference_id` (as of `develop`, Dec 2026) | `UNIQUE(idempotency_key)` on every journal entry; API `Idempotency-Key` header |
| Undo | Compensation hard- or soft-deletes rows | Append-only: compensation posts a reversing entry; nothing is deleted |
| Expiry | n/a (currency value) | Lots with `expires_at`, FIFO burn, expiry job |
| Balance read | Aggregate on every read | Cached projection on the account row, updated in the same transaction; verified by reconciliation |

### 4.2 Medusa docs tutorial: "Implement Loyalty Points System"
Path: `www/apps/resources/app/how-to-tutorials/tutorials/loyalty-points/page.mdx`. Code: `medusajs/examples/loyalty-points`. The tutorial now carries a note that it predates the Loyalty Plugin and suggests the Store Credit Module as an alternative.

What it builds, verified against the source:
- One model, `loyalty_point { id, points: number, customer_id unique }`: a **balance column**.
- `addPoints` and `deductPoints` do **read, then `updateLoyaltyPoints`** with no row lock or version check.
- `handleOrderPointsWorkflow`, run from an `order.placed` subscriber: if the cart had a loyalty promotion, `deductPurchasePointsStep` runs (its compensation calls `addPoints`); otherwise `addPurchaseAsPointsStep` runs (its compensation calls `deductPoints`). Rate: 1 point = 1 currency unit, `Math.floor(total)`.
- Redemption creates a customer-specific **promotion** on the cart (`applyLoyaltyOnCartWorkflow`) guarded by `acquireLockStep` on the cart id. A `completeCartWorkflow.hooks.validate` hook re-checks the balance.
- It does **not** cover cancellations, refunds, expiry, tiers, history, or duplicate events. Its "Next steps" lists history as future work.

**Why this is not the tutorial:**

| Topic | Tutorial | This plugin |
| --- | --- | --- |
| Storage | Mutable `points` column | Append-only journal entries + postings; balance is derived |
| Duplicate `order.placed` | Credits again (no dedupe) | `earn:order:{order_id}` unique key, so the second delivery is a no-op |
| Concurrency | Read-then-update, lost-update race across processes; lock only on cart | Postgres `FOR UPDATE` on the points account inside the posting transaction |
| Earn while redeeming | Earn **or** burn per order (exclusive) | Independent: an order can redeem (via store credit) and still earn on the paid amount, per rules |
| Refunds / cancel | Not handled | Target-state reversal per order; partial refunds; refund before earn |
| Expiry | None | Lots, FIFO, scheduled expiry, "expiring soon" |
| Rules | Hard-coded `Math.floor(amount)` | json-rules-engine rules, versioned, recorded on each entry |
| Tiers | None | Qualification window, multipliers, grace period |
| Compensation | Inverse mutation (`addPoints`/`deductPoints`), which can itself fail on insufficient balance | Reversing journal entry with its own idempotency key; never blocked by balance checks |
| Audit | None | Every point traceable to entry → rule version → order |

### 4.3 Why build on Medusa at all
Medusa v2 gives the pieces a real loyalty service needs: isolated modules with their own migrations, workflows with compensation and stored executions (`idempotent`, `retentionTime`, `transactionId`), subscribers, scheduled jobs, the Locking Module (Redis or Postgres provider), and Query across modules. The project focuses on the domain logic rather than plumbing, and the result is installable by real stores.

## 5. Functional requirements

### Ledger
- **FR-1** The system keeps a points account per registered customer (created lazily on first activity) and fixed system accounts: `system:issued`, `system:redeemed`, `system:expired`, `system:adjustment`, `system:writeoff`.
- **FR-2** Every change to points is a journal entry with ≥ 2 postings whose signed amounts sum to 0. Unbalanced entries are rejected before insert.
- **FR-3** Journal entries and postings are immutable. Corrections are new entries that reference the original (`reverses_entry_id`).
- **FR-4** Every entry has a unique `idempotency_key`. Posting with an existing key returns the existing entry and does not error.
- **FR-5** Each entry stores the rule versions and tier that produced it (`rule_version_ids`, `tier_code`) for audit and replay.

### Earning
- **FR-6** On `order.placed`, run `earnPointsForOrderWorkflow` for orders with a registered customer.
- **FR-7** Points = rules engine output on order facts (lines, totals, sales channel, customer tier, order time), floored to an integer, with an optional per-order cap.
- **FR-8** Each earn creates a lot with `expires_at = order.created_at + lot_ttl` (configurable, default 365 days, or `null` for no expiry).
- **FR-9** Earning is idempotent per order: at most one EARN entry per `order_id`.
- **FR-10** Optional `pending` mode: points are credited only after `order.completed` or after N days (return window). Default: earn on `order.placed`.

### Redemption
- **FR-11** A shopper redeems `points` to store credit via `POST /store/customers/me/loyalty/redemptions` with an `Idempotency-Key` header.
- **FR-12** Burn rules define the conversion (e.g. 100 points = 1.00 in currency X), minimum points, step size, and daily cap.
- **FR-13** Redemption consumes lots FIFO by `expires_at` (nulls last), then `created_at`. It never consumes expired lots.
- **FR-14** Redemption is atomic: either the points are debited **and** the store credit is credited, or neither (saga with compensation).
- **FR-15** The same `Idempotency-Key` with the same body returns the original result. With a different body it returns `409 Conflict`.

### Reversal
- **FR-16** On `order.canceled`, reverse all net points earned for the order.
- **FR-17** On `payment.refunded`, resolve the order and reverse points in proportion to the refunded amount (`floor(earned × (basis − refunded) / basis)` is the new target).
- **FR-18** Reversal converges to a target state: repeated, duplicated or out-of-order refund events produce the same final ledger.
- **FR-19** If the customer already spent the points, behaviour follows `negative_balance_policy`: `allow` (the account goes negative and redemptions are blocked until it is positive; default) or `write_off` (debit to zero, remainder to `system:writeoff`).
- **FR-20** Clawback consumes the order's own lot first, then FIFO from other open lots.

### Expiry
- **FR-21** A scheduled job expires lots whose `expires_at <= now()` with `points_remaining > 0` by posting EXPIRE entries keyed `expire:lot:{lot_id}`.
- **FR-22** The store API shows points expiring in the next 30 days (configurable).
- **FR-23** Emit `loyalty.points_expiring` N days before expiry (for notifications). Delivery is out of scope.

### Tiers
- **FR-24** Admins define tiers with `rank`, `threshold` (qualifying points in a rolling window, default 365 days), `earn_multiplier` and `benefits` (JSON).
- **FR-25** Qualifying points = EARN minus REVERSAL in the window. Redemptions and expiry do **not** lower qualifying points.
- **FR-26** Upgrades apply immediately after an earn. Downgrades are evaluated by a nightly job and apply after a `grace_days` period.
- **FR-27** The current tier is a fact in the rules engine and its multiplier is applied after the base calculation.

### Rules
- **FR-28** Admins create, update (which creates a new version), activate and archive earn and burn rules. Rules have `priority`, `starts_at` and `ends_at`.
- **FR-29** `POST /admin/loyalty/rules/simulate` evaluates rules against a sample order or a real `order_id` without posting anything.
- **FR-30** Rule evaluation is deterministic: it uses order time, not wall-clock time, so the same order replays to the same points.

### Admin and ops
- **FR-31** Manual adjustment (credit or debit) with a mandatory reason, the actor id, and an `Idempotency-Key`.
- **FR-32** Customer ledger view: entries, postings, lots, tier history.
- **FR-33** Reconciliation job: checks invariants (§6.1), backfills earn for orders missed in the last 48 h, and reports drift (`loyalty.reconciliation_failed` event plus a log).
- **FR-34** Liability report: outstanding points, issued, redeemed, expired and written off per period.
- **FR-35** Events emitted: `loyalty.points_earned`, `loyalty.points_redeemed`, `loyalty.points_reversed`, `loyalty.points_expired`, `loyalty.points_expiring`, `loyalty.tier_changed`.

## 6. Non-functional requirements

### 6.1 Correctness invariants (checked by tests and the reconciler)
- **I1** For every entry: `SUM(postings.amount) = 0`.
- **I2** Globally: `SUM(all postings) = 0`.
- **I3** For every account: `account.balance = SUM(postings.amount WHERE account_id)`.
- **I4** For every customer account with balance ≥ 0: `balance = SUM(lots.points_remaining WHERE status = 'open')`.
- **I5** `0 ≤ lot.points_remaining ≤ lot.points_initial`.
- **I6** At most one EARN entry per order. `order_state.net_points = SUM(EARN + REVERSAL postings for that order on the customer account)`.
- **I7** For every redemption with `status = completed`: there is exactly one REDEEM entry and exactly one store credit transaction with `reference_id = redemption.id`.
- **I8** No entry is ever updated or deleted (enforced by a DB trigger in M5; by code review before that).

### 6.2 Idempotency
- Event-driven work: deterministic keys (`earn:order:{id}`, `order:{id}:target:{points}`, `expire:lot:{id}`, `comp:{entry_id}`).
- API writes: client `Idempotency-Key` (UUID), stored with a request hash; 24 h replay window minimum.
- Workflows run with `idempotent: true` + `transactionId = key` + `retentionTime` (Medusa feature) as a first filter. **The DB unique constraint is the guarantee**, so correctness does not depend on Redis.

### 6.3 Performance targets (single Medusa instance, Docker Postgres/Redis, laptop; to be measured in M5)
| Operation | Target |
| --- | --- |
| Earn workflow execution (subscriber start → commit) | p95 ≤ 150 ms, p99 ≤ 300 ms |
| `GET /store/customers/me/loyalty` | p95 ≤ 30 ms |
| Redemption (incl. store credit write) | p95 ≤ 300 ms |
| Sustained earn throughput | ≥ 200 orders/s without invariant violations |
| Hot-account contention (50 parallel redemptions, 1 account) | 0 overspends; p95 ≤ 1 s |
| Expiry job | 100k lots in ≤ 60 s |

### 6.4 Other
- Points are integers (`BIGINT`). Currency amounts use Medusa `bigNumber` / `MathBN`; never JS floats.
- All timestamps in UTC; `occurred_at` (business time) is separate from `created_at` (system time).
- Observability: structured logs with `idempotency_key`, `order_id`, `entry_id`; counters per entry type; duplicate-suppressed counter; compensation counter.
- Test coverage: ledger service ≥ 90% lines; property-based tests for invariants (fast-check).

## 7. Data model

Module name: `loyalty_ledger` (avoids clashing with the official `loyalty` module key). Table prefix `ll_`. Defined with Medusa DML (`model.define`); ids via `model.id({ prefix })`.

### `ll_account`
| Column | Type | Notes |
| --- | --- | --- |
| id | text PK | `llacc_…` |
| kind | enum `customer`, `system` | |
| code | text UNIQUE | `customer:{customer_id}` or `system:issued`, etc. |
| customer_id | text NULL, UNIQUE where not null | linked to Customer via module link |
| balance | bigint, default 0 | cached projection (I3); written only by the posting service |
| version | int | bumped on every posting; used for optimistic reads and ETags |
| created_at / updated_at | timestamptz | |

### `ll_journal_entry`
| Column | Type | Notes |
| --- | --- | --- |
| id | text PK | `llje_…` |
| idempotency_key | text UNIQUE NOT NULL | see §6.2 |
| type | enum `earn`, `redeem`, `reversal`, `expire`, `adjust`, `compensation` | |
| reference_type | text | `order`, `redemption`, `lot`, `admin` |
| reference_id | text | indexed with reference_type |
| reverses_entry_id | text NULL FK | for compensation and reversals |
| rule_version_ids | jsonb | e.g. `["llrv_01", "llrv_07"]` |
| tier_code | text NULL | tier at the time of posting |
| occurred_at | timestamptz | business time |
| actor_id | text NULL | admin user for adjustments |
| note | text NULL | |
| metadata | jsonb NULL | |
| created_at | timestamptz | |

### `ll_posting`
| Column | Type | Notes |
| --- | --- | --- |
| id | text PK | `llp_…` |
| entry_id | text FK | |
| account_id | text FK | index `(account_id, created_at)` |
| amount | bigint, CHECK ≠ 0 | signed: + increases the account |
| created_at | timestamptz | |

### `ll_lot`
| Column | Type | Notes |
| --- | --- | --- |
| id | text PK | `lllot_…` |
| account_id | text FK | |
| source_entry_id | text FK | the EARN or positive ADJUST entry |
| points_initial | bigint > 0 | |
| points_remaining | bigint, CHECK 0..initial | |
| expires_at | timestamptz NULL | index `(account_id, expires_at, created_at) WHERE points_remaining > 0` |
| status | enum `open`, `depleted`, `expired` | |
| created_at | timestamptz | |

### `ll_lot_allocation`
How many points each debit entry took from each lot. This makes reversal and compensation exact.
| Column | Type |
| --- | --- |
| id | text PK |
| lot_id | text FK |
| entry_id | text FK |
| points | bigint (+ consumed, − restored) |

### `ll_order_state`
One row per order. Earn and reversal both lock it, which makes delivery order irrelevant.
| Column | Type | Notes |
| --- | --- | --- |
| order_id | text PK | |
| customer_id | text | |
| basis_amount | numeric | earnable amount at earn time |
| refunded_amount | numeric, default 0 | monotonic max of observed refunds |
| canceled | bool | |
| gross_points | bigint NULL | rules output before refunds; NULL until earned |
| net_points | bigint, default 0 | what the ledger currently holds for this order |
| earn_entry_id | text NULL | |
| updated_at | timestamptz | |

### `ll_redemption`
| Column | Type | Notes |
| --- | --- | --- |
| id | text PK | `llred_…` |
| customer_id, account_id | text | |
| idempotency_key | text UNIQUE | from the header, namespaced by customer |
| request_hash | text | sha256 of normalized body |
| points | bigint | |
| currency_code | text | |
| credit_amount | numeric | |
| status | enum `pending`, `completed`, `failed`, `compensated` | |
| entry_id | text NULL | REDEEM entry |
| store_credit_account_id / store_credit_transaction_id | text NULL | official plugin ids |
| error | jsonb NULL | |
| created_at / updated_at | timestamptz | |

### `ll_rule` and `ll_rule_version`
| `ll_rule` | `ll_rule_version` (immutable) |
| --- | --- |
| id, name, kind (`earn` \| `burn`), status (`draft` \| `active` \| `archived`), current_version_id, created_at | id, rule_id, version int, definition jsonb (json-rules-engine rule), priority, starts_at, ends_at, created_by, created_at |

### `ll_tier` and `ll_customer_tier`
| `ll_tier` | `ll_customer_tier` |
| --- | --- |
| id, code UNIQUE, name, rank int UNIQUE, threshold bigint, earn_multiplier numeric(5,2), benefits jsonb, grace_days int | customer_id PK, tier_id, qualifying_points bigint, qualified_at, grace_until NULL, updated_at |

### Module links (`src/links`)
- Customer ↔ `ll_account` (one-to-one), so Query can return `customer.loyalty_account.balance`.
- Order ↔ `ll_order_state` (read-only link; verify `readOnly` link support for this case in docs `module-links/read-only`).

## 8. Events and workflows

All workflows use `createWorkflow` / `createStep` from `@medusajs/framework/workflows-sdk`. **Rule:** any lock → check → write sequence happens inside **one module service method** (one DB transaction). Locks never span steps.

### 8.1 `earnPointsForOrderWorkflow`
Trigger: subscriber on `order.placed` (`OrderWorkflowEvents.PLACED`). Run with `transactionId: earn:order:{id}`; workflow options `idempotent: true, retentionTime: 7d`.

| # | Step | Does | Compensation |
| --- | --- | --- | --- |
| 1 | `useQueryGraphStep` (core) | Load order: customer, items, totals, sales channel, created_at | none (read) |
| 2 | `guardEligibleStep` | Skip guests, zero totals, excluded sales channels; returns `skip` | none |
| 3 | `loadCustomerTierStep` | Current tier + multiplier | none (read) |
| 4 | `evaluateEarnRulesStep` | Pure: active rule versions at `order.created_at` → `{points, ruleVersionIds}` | none (pure) |
| 5 | `postEarnStep` | One transaction: upsert + lock `ll_order_state`, compute `target = gross × (basis − refunded)/basis`, insert EARN entry (`earn:order:{id}`, ON CONFLICT DO NOTHING), postings, lot, update balance | post a `compensation` entry keyed `comp:{entry_id}` that reverses the postings and lot; never delete |
| 6 | `recomputeTierStep` | Update qualifying points; upgrade if over the threshold | restore previous `ll_customer_tier` snapshot |
| 7 | `emitEventStep` (core) | `loyalty.points_earned`, `loyalty.tier_changed` | none (Medusa releases grouped events only after success; verify for subscriber-triggered runs) |

### 8.2 `redeemPointsWorkflow`
Trigger: store API. `transactionId: redeem:{customer_id}:{Idempotency-Key}`.

| # | Step | Does | Compensation |
| --- | --- | --- | --- |
| 1 | `claimRedemptionStep` | Insert `ll_redemption(pending)` with the idempotency key; if it exists with the same hash, short-circuit and return it; different hash → 409 | mark `failed` |
| 2 | `evaluateBurnRulesStep` | Pure: conversion, min, step, daily cap → `credit_amount` | none |
| 3 | `ensureStoreCreditAccountStep` | Find or create the customer's store credit account for the currency (official `createStoreCreditAccountsWorkflow`, exported from `@medusajs/loyalty-plugin/workflows`) | none (an empty account is harmless and reused) |
| 4 | `debitPointsStep` | One transaction: `SELECT … FOR UPDATE` on `ll_account`, check balance and policy, pick FIFO lots `WHERE expires_at > now()`, insert REDEEM entry + postings + allocations | `compensation` entry restoring the same allocations to the same lots (expired lots are picked up by the next expiry run) |
| 5 | `creditStoreCreditStep` | Official `creditStoreCreditAccountWorkflow.runAsStep(...)` (`runAsStep` exists on workflows created with `createWorkflow`; check how it behaves inside our compensation chain) with `reference: "loyalty_redemption"`, `reference_id: redemption.id` | official step's compensation (deletes the store credit transaction) |
| 6 | `completeRedemptionStep` | Status `completed`, store ids | none (last step) |
| 7 | `emitEventStep` | `loyalty.points_redeemed` | none |

Failure in step 5 → step 4 compensation (points restored) → step 1 compensation (`failed`). Response is `502` with the redemption id; a retry with the same key is allowed and re-runs it.

### 8.3 `reconcileOrderPointsWorkflow` (reversal)
Triggers: `order.canceled`; `payment.refunded` (payload `{ id }` of the payment; resolve the order through payment → payment collection → order with Query; verify the graph path); also called by the reconciler.

| # | Step | Does | Compensation |
| --- | --- | --- | --- |
| 1 | `useQueryGraphStep` | Order status, totals, sum of refunds | none |
| 2 | `applyOrderTargetStep` | One transaction: lock `ll_order_state` (create if missing, as with refund before earn), `refunded_amount = max(old, new)`, `canceled \|= new`; if `gross_points` is NULL, stop (earn will apply the target); else `target = canceled ? 0 : floor(gross × (basis − refunded)/basis)`, `delta = target − net_points`; if `delta < 0`, post REVERSAL keyed `order:{id}:target:{target}` with lot clawback (FR-20) and `negative_balance_policy` | `compensation` entry reversing the REVERSAL |
| 3 | `recomputeTierStep` | May lower qualifying points (downgrade still waits for the nightly job + grace) | restore snapshot |
| 4 | `emitEventStep` | `loyalty.points_reversed` | none |

Because the target only goes down and the key contains the target, duplicates hit the unique key, and a stale event computes `delta ≥ 0` and does nothing.

### 8.4 Scheduled jobs (`src/jobs`, `export const config = { name, schedule }`)
| Job | Schedule | Does |
| --- | --- | --- |
| `expire-points` | `*/15 * * * *` | Batch lots due; per account, one transaction: lock the account, re-check the lot under the lock, post EXPIRE `expire:lot:{id}`. Compensation not needed: one transaction per account. |
| `notify-expiring` | `0 3 * * *` | Emit `loyalty.points_expiring` for lots expiring in N days (once per lot per threshold). |
| `tier-maintenance` | `0 2 * * *` | Recompute rolling qualifying points; start grace; downgrade when grace ends. |
| `reconcile-ledger` | `30 * * * *` | Check I1–I7 incrementally; backfill earn for `order.placed` orders missing from `ll_order_state` in the last 48 h; emit `loyalty.reconciliation_failed` on drift. |

### 8.5 Other workflows
- `adjustPointsWorkflow` (admin): one ADJUST entry; key `adjust:{actor_id}:{Idempotency-Key}`; positive adjustments create a lot.
- `upsertRuleWorkflow`, `activateRuleVersionWorkflow`, `upsertTierWorkflow`: simple CRUD, with compensation that deletes the created row (config data, not ledger data).

## 9. API surface

Routes follow Medusa file-based routing (`src/api/**/route.ts`). Bodies are validated with Zod through `validateAndTransformBody` in `src/api/middlewares.ts`. Admin routes need an authenticated admin user. `/store/customers/me/*` routes need an authenticated customer (`req.auth_context.actor_id`).

### Store
| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/store/customers/me/loyalty` | balance, tier, next tier progress, points expiring in 30 days |
| GET | `/store/customers/me/loyalty/entries` | paginated history (`limit`, `offset`, `type`) |
| POST | `/store/customers/me/loyalty/redemptions` | body `{ points, currency_code }`, header `Idempotency-Key`; 201 / 200 (replay) / 409 / 422 |
| GET | `/store/customers/me/loyalty/redemptions/:id` | redemption status |
| GET | `/store/loyalty/tiers` | public tier ladder and benefits |
| POST | `/store/loyalty/quote` | points that a cart would earn (uses the simulate path; no writes) |

### Admin
| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/admin/loyalty/accounts/:customer_id` | balance, tier, lots |
| GET | `/admin/loyalty/accounts/:customer_id/entries` | entries with postings and allocations |
| POST | `/admin/loyalty/accounts/:customer_id/adjustments` | `{ points, reason }` + `Idempotency-Key` |
| GET / POST | `/admin/loyalty/rules` | list, create (draft) |
| GET / POST / DELETE | `/admin/loyalty/rules/:id` | read, new version, archive |
| POST | `/admin/loyalty/rules/:id/activate` | activate a version |
| POST | `/admin/loyalty/rules/simulate` | `{ order_id }` or `{ order: {...} }` → points + matched rules |
| GET / POST | `/admin/loyalty/tiers`, `/admin/loyalty/tiers/:id` | tier CRUD |
| GET | `/admin/loyalty/reports/liability?from&to` | issued / redeemed / expired / outstanding |
| GET | `/admin/loyalty/reconciliation` | last run, violations |
| POST | `/admin/loyalty/_dev/order-events` | **dev and load-test only** (enabled by `LOYALTY_DEV_ROUTES=true`): emit `order.placed` / `payment.refunded` for seeded orders, including deliberate duplicates |

## 10. Rules DSL

Rules are stored as [json-rules-engine](https://github.com/CacheControl/json-rules-engine) rule objects (ISC). The engine instance is built once per active rule set version and cached in memory. Facts passed per evaluation:

```jsonc
{
  "order":    { "id": "order_01", "total": 2450.00, "subtotal": 2300.00, "currency_code": "inr",
                "sales_channel_id": "sc_app", "created_at": "2026-12-19T18:30:00Z",
                "day_of_week": 6, "item_count": 3 },
  "items":    [{ "product_id": "prod_1", "category_ids": ["pcat_coffee"], "subtotal": 900 }],
  "customer": { "id": "cus_1", "tier": "gold", "order_count": 12, "days_since_signup": 400 }
}
```

Event types the evaluator understands, and how they combine: base `earn_rate` (the highest-priority match wins) + additive `bonus_points` + `category_rate` per line → × `multiplier` (product of matches) → × tier multiplier → `floor` → `cap`.

**Base rate: 1 point per 10 currency units on the earnable subtotal**
```json
{
  "name": "base-earn",
  "priority": 1,
  "conditions": { "all": [ { "fact": "order", "path": "$.subtotal", "operator": "greaterThan", "value": 0 } ] },
  "event": { "type": "earn_rate", "params": { "points": 1, "per_amount": 10, "basis": "subtotal" } }
}
```

**Weekend double points on the app channel**
```json
{
  "name": "weekend-app-2x",
  "priority": 10,
  "conditions": { "all": [
    { "fact": "order", "path": "$.day_of_week", "operator": "in", "value": [0, 6] },
    { "fact": "order", "path": "$.sales_channel_id", "operator": "equal", "value": "sc_app" }
  ] },
  "event": { "type": "multiplier", "params": { "factor": 2 } }
}
```

**200 bonus points on a first order over 1,000**
```json
{
  "name": "first-order-bonus",
  "priority": 5,
  "conditions": { "all": [
    { "fact": "customer", "path": "$.order_count", "operator": "equal", "value": 1 },
    { "fact": "order", "path": "$.subtotal", "operator": "greaterThanInclusive", "value": 1000 }
  ] },
  "event": { "type": "bonus_points", "params": { "points": 200 } }
}
```

**Category rate: 3 points per 10 on coffee lines** (custom operator `containsAny`, registered with `engine.addOperator`)
```json
{
  "name": "coffee-3x",
  "conditions": { "all": [ { "fact": "line", "path": "$.category_ids", "operator": "containsAny", "value": ["pcat_coffee"] } ] },
  "event": { "type": "category_rate", "params": { "points": 3, "per_amount": 10 } }
}
```
(Line rules run once per item with a `line` fact.)

**Burn rule: 100 points = 10.00 INR, minimum 500, steps of 100, max 5,000 per day**
```json
{
  "name": "burn-inr",
  "conditions": { "all": [ { "fact": "redemption", "path": "$.currency_code", "operator": "equal", "value": "inr" } ] },
  "event": { "type": "conversion", "params": { "points": 100, "amount": 10, "min_points": 500, "step": 100, "daily_cap_points": 5000 } }
}
```

Validation on save: JSON schema per event type, a dry run on a fixture order, and rejection of unknown facts or operators.

## 11. Edge cases

| Case | Expected behaviour | How |
| --- | --- | --- |
| **Duplicate `order.placed`** (retry, redelivery, manual replay) | One EARN entry | Workflow `idempotent` short-circuit; then `UNIQUE(idempotency_key)` → `ON CONFLICT DO NOTHING`, return the existing entry |
| **Concurrent duplicates** (two workers at once) | One EARN entry; the other run succeeds as a no-op | Unique constraint plus `ll_order_state` row lock; Medusa may also raise `SkipExecutionError` for the same transaction id (treat as success) |
| **Out of order: refund before earn** | Final net = points on (basis − refunded) | Refund creates `ll_order_state` with `refunded_amount`; earn reads it under the lock and posts only the net |
| **Out of order: older refund after newer** (refund 2 total 600 processed, then refund 1 total 200) | No change on the stale event | `refunded_amount = max()`; target unchanged → delta 0 |
| **Partial refund** 30% of a 1,000-point order | −300 | target = floor(1000 × 0.7) = 700; delta −300 |
| **Two partial refunds then cancel** | Ends at 0 | Each step lowers the target; cancel sets target 0 |
| **Refund after the points were spent** | Per policy: negative balance or write-off | FR-19; clawback order FR-20 |
| **Expiry during redemption** | Never redeem an expired point; never expire a point that was redeemed | Both lock the same `ll_account` row; lot selection and expiry re-check `expires_at` and `points_remaining` under the lock |
| **Lot expires between redemption debit and compensation** | Restored points end up expired | Compensation restores the allocation; the next expiry run expires it (audit shows both) |
| **Concurrent redemptions on one account** (double click, two devices) | Never below zero (unless the policy allows); same key → one redemption | Row lock + balance check in one transaction; `ll_redemption.idempotency_key` unique |
| **Store credit write fails** | Points restored, redemption `failed`, retry allowed | Saga compensation §8.2 |
| **Process crash between steps** | Workflow resumes or compensates; the ledger stays balanced | Medusa workflow engine (Redis) stores execution; each step is one DB transaction; the reconciler catches leftovers |
| **Rule edited while orders are in flight** | Order uses rules active at `order.created_at` | Versioned rules; `rule_version_ids` stored on the entry |
| **Customer deleted** | Ledger kept (financial record); account frozen | Soft link; account `metadata.frozen = true` |
| **Order edit / exchange changes total** | v1: treated like a refund if the total drops; increases ignored (documented) | Re-run target with the new basis (v2) |
| **Zero or negative points from rules** | No entry posted | `points ≤ 0` → skip with reason `no_points` |

## 12. Metrics

**Business** (from the ledger, via the liability report): points issued, redeemed, expired (breakage %), written off; outstanding liability; redemption rate; active members; tier distribution; average points per order.

**Technical** (structured logs → counters; OpenTelemetry in M5): `loyalty_entries_total{type}`, `loyalty_duplicate_suppressed_total{source}`, `loyalty_compensations_total{workflow}`, `loyalty_workflow_duration_ms{workflow}` (p50/p95/p99), `loyalty_lock_wait_ms`, `loyalty_invariant_violations_total` (**must be 0**), `loyalty_reconciler_backfills_total`.

## 13. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Medusa API churn (workflow SDK, plugin CLI, store credit workflow signatures) | Build breaks | Pin Medusa 2.24.x; wrap official workflows behind one adapter file; integration tests against the pinned version |
| `payment.refunded` payload only carries the payment id | Wrong order or amount | Resolve via Query; integration test with a real refund; fall back to `order.canceled` and the reconciler |
| Hot account under heavy contention | Lock waits, timeouts | Short transactions; `lock_timeout`; no network I/O inside the lock; k6 hot-account scenario |
| Large ledger growth | Slow balance aggregates | Cached `balance` projection; `(account_id, created_at)` index; reconciler works incrementally from a checkpoint |
| Rules misconfiguration issues too many points | Financial loss | Simulate endpoint, per-order cap, draft → active flow, rule version on every entry for audit and targeted reversal |
| Scope creep (admin UI, notifications) | Never ships | Milestones; UI is a stretch goal |
| Confusion with the official plugin | Adoption | Clear naming (`loyalty_ledger`), README section, integration rather than replacement |

## 14. Milestones

| Milestone | Scope | Acceptance criteria |
| --- | --- | --- |
| **M0: Scaffold** | Plugin scaffold, Docker Compose, CI (lint, typecheck, unit), test Medusa app wired to the plugin | `docker compose up` healthy; `npx medusa plugin:develop` + `plugin:add` in a test app boots; CI green on an empty test |
| **M1: Ledger core** | DML models + migrations; `postEntry` service (balanced check, idempotent insert, balance projection, lots, allocations); invariant checker | Unbalanced entry rejected; same key twice → one entry; property test (fast-check, 10k random ops) keeps I1–I5; 50 concurrent debits on one account never overspend |
| **M2: Earn** | `order.placed` subscriber, `earnPointsForOrderWorkflow`, rules engine with a base rate, `ll_order_state`, store balance route | Integration: place an order → points; emit the same event 5× → 1 entry; k6 `earn-load.js` with 20% duplicates → issued points = expected exactly |
| **M3: Redeem + expiry** | Redemption saga to official store credit, Idempotency-Key, FIFO lots, expiry job, history route | Store credit balance increases by the exact conversion; injected failure in the store credit step → points restored, I7 holds; expiry vs redemption race test passes 1,000 iterations |
| **M4: Reversal, tiers, rules admin** | Cancel/refund target reconciliation, negative balance policy, tiers + jobs, rules CRUD + versioning + simulate | Edge-case table §11 automated (each row a test); refund-before-earn converges; tier upgrade on earn, downgrade after grace |
| **M5: Hardening & showcase** | Reconciler + backfill, metrics, immutability trigger, k6 suite with published numbers, README demo GIF, v0.1.0 | k6 report in `docs/perf.md` with p95s vs §6.3; 0 invariant violations after a 30-minute soak; demo script runs end to end in < 5 min |
