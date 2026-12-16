# Tasks

Each checkbox is roughly one GitHub issue (½ to 1 day). Work top to bottom. The acceptance criteria for each milestone are in [PRD §14](PRD.md#14-milestones).

Conventions: branch `m<N>/<short-name>`; every PR updates the docs it touches; tests are part of the task, not a follow-up.

---

## M0: Scaffold and infra

- [ ] **Scaffold the plugin.** Current command (Medusa docs, `learn/fundamentals/plugins/create`): `npx create-medusa-app medusa-loyalty-ledger-scaffold --plugin`. Scaffold into a temp folder, then move `package.json`, `tsconfig.json`, `src/` boilerplate and scripts into this repo, keeping the existing docs and `src/README.md`. Set the package name to `medusa-loyalty-ledger`, `"license": "MIT"`, `engines.node >= 22`.
- [ ] Pin Medusa packages to the same version (target 2.24.x) as dev and peer dependencies. Add `@medusajs/loyalty-plugin` as a peer dependency.
- [ ] Create a test Medusa app next to the repo (`npx create-medusa-app loyalty-test-store`), point it at the Compose Postgres and Redis, and install the official Loyalty Plugin.
- [ ] Wire the dev loop: `npx medusa plugin:develop` in the plugin, `npx medusa plugin:add medusa-loyalty-ledger` in the test app; register both plugins in `medusa-config.ts`.
- [ ] Configure Redis modules in the test app: event bus (`@medusajs/medusa/event-bus-redis`), workflow engine (`@medusajs/medusa/workflow-engine-redis`), locking (`@medusajs/medusa/locking` + `locking-redis` provider). Check the exact `resolve` paths in the docs.
- [ ] `docker-compose.yml` health checks; `.env.example` (`DATABASE_URL`, `REDIS_URL`, `LOCKING_REDIS_URL`, `LOYALTY_DEV_ROUTES`).
- [ ] Lint and format (ESLint + Prettier), `tsc --noEmit`, Jest config (unit vs integration projects).
- [ ] GitHub Actions: install, lint, typecheck, unit tests; a Postgres service container for integration tests.
- [ ] Seed script: 1 region (INR), 1 product, 100 customers, N placed orders for load tests.

## M1: Ledger core

- [ ] DML models: `ll_account`, `ll_journal_entry`, `ll_posting`, matching PRD §7. Indexes and the unique `idempotency_key`.
- [ ] DML models: `ll_lot`, `ll_lot_allocation`, with `CHECK (points_remaining BETWEEN 0 AND points_initial)` (raw SQL in a migration if DML can't express it).
- [ ] Module definition `Module("loyalty_ledger", { service })`, `LedgerService extends MedusaService({...})`; generate migrations with `npx medusa plugin:db:generate`.
- [ ] Seed system accounts (`system:issued`, `redeemed`, `expired`, `adjustment`, `writeoff`) in a migration or loader.
- [ ] `postEntry(input)`: validate Σ = 0, non-zero postings, ≥ 2 postings; `INSERT … ON CONFLICT (idempotency_key) DO NOTHING`; return the existing entry on conflict. Unit-test the pure validation from `ledger-types.ts`.
- [ ] Account locking helper: `lockAccounts(ids)` sorted, `FOR UPDATE`, throws if not in a transaction; `SET LOCAL lock_timeout`.
- [ ] Balance projection update in the same transaction. Decide: cache system balances or not (benchmark, record an ADR in ARCHITECTURE.md §8).
- [ ] `debitWithLots(account, points, policy)`: FIFO selection, allocations, lot status transitions.
- [ ] `getBalance`, `listEntries` (paginated), `listOpenLots`.
- [ ] Invariant checker (SQL for I1–I5) as a service method + Jest helper `expectLedgerConsistent()`.
- [ ] Property test (fast-check): random sequences of credit, debit and expire across 20 accounts → invariants hold after each step.
- [ ] Concurrency test: 50 parallel `debitWithLots` on one account (real Postgres) → no overspend, balance = Σ postings.
- [ ] Module link: Customer ↔ `ll_account` (`src/links/customer-loyalty-account.ts`); Query returns `customer.loyalty_account`.

## M2: Earn

- [ ] Rules evaluator v0: wrap json-rules-engine; `earn_rate` event only; facts builder from a Query order result; deterministic time from `order.created_at`.
- [ ] `ll_order_state` model + `postEarn` service method (upsert, lock, target calculation, EARN entry, lot, state update) in one transaction.
- [ ] Steps: `guardEligibleStep`, `evaluateEarnRulesStep`, `postEarnStep` (compensation = mirror entry `comp:{entry_id}`).
- [ ] `earnPointsForOrderWorkflow` with `idempotent: true`, `retentionTime`; treat `SkipExecutionError` as success.
- [ ] Subscriber `src/subscribers/order-placed.ts` (`event: "order.placed"`) → run with `transactionId: earn:order:{id}`.
- [ ] Store route `GET /store/customers/me/loyalty` (balance, lots expiring in 30 days).
- [ ] Dev route `POST /admin/loyalty/_dev/order-events`, gated by `LOYALTY_DEV_ROUTES=true`, emitting events via the Event Module with `duplicate: n`.
- [ ] Integration test: place a real order → points; emit 5× → 1 entry.
- [ ] `k6/earn-load.js` working against the dev route; record a first baseline (not published yet).

## M3: Redeem and expiry

- [ ] `ll_redemption` model; claim with request hash; replay → 200; mismatch → 409.
- [ ] Burn rules: `conversion` event (rate, min, step, daily cap) in the evaluator.
- [ ] Adapter `official-store-credit.ts`: find or create the account (`createStoreCreditAccountsWorkflow`), credit (`creditStoreCreditAccountWorkflow`). The only file that imports `@medusajs/loyalty-plugin/workflows`.
- [ ] `redeemPointsWorkflow` (claim → burn rules → ensure account → debit → credit → complete) with compensation per PRD §8.2.
- [ ] Route `POST /store/customers/me/loyalty/redemptions` (Zod body, `Idempotency-Key` required) + `GET …/redemptions/:id`.
- [ ] Fault-injection test: the credit step throws → points restored, redemption `failed`, I7 holds.
- [ ] Race test: 50 parallel redemptions, different keys, same account.
- [ ] Optional `acquireLockStep` per customer; verify it releases on compensation.
- [ ] Job `src/jobs/expire-points.ts`: batched, per-account transaction, `expire:lot:{id}` key.
- [ ] Race test: expiry job vs redemption on lots expiring "now", 1,000 iterations.
- [ ] Route `GET /store/customers/me/loyalty/entries`.
- [ ] Job `notify-expiring` → `loyalty.points_expiring` event.

## M4: Reversal, tiers, rules admin

- [ ] `applyOrderTarget` service method (monotonic refunded amount, cancel flag, target, delta, clawback order, `negative_balance_policy`).
- [ ] `reconcileOrderPointsWorkflow` + subscribers for `order.canceled` and `payment.refunded` (resolve payment → order via Query; write an integration test that proves the graph path).
- [ ] Update `postEarn` to respect a pre-existing `refunded_amount` (refund-before-earn).
- [ ] Edge-case suite: one test per row of PRD §11.
- [ ] Tier models + `recomputeTierStep`; tier fact + multiplier in the evaluator.
- [ ] Job `tier-maintenance` (rolling window, grace, downgrade) + `loyalty.tier_changed`.
- [ ] Rules models (`ll_rule`, `ll_rule_version`) + admin CRUD routes + activate; JSON-schema validation per event type.
- [ ] Evaluator v1: `bonus_points`, `multiplier`, `category_rate` (per-line facts, `containsAny` operator), cap; engine cache keyed by rule set version.
- [ ] `POST /admin/loyalty/rules/simulate`; `POST /store/loyalty/quote`.
- [ ] Admin routes: account view, entries, adjustments (`adjustPointsWorkflow`), tiers CRUD.

## M5: Hardening and showcase

- [ ] Reconciler job: incremental invariant checks from a checkpoint, earn backfill for the last 48 h, stale `pending` redemptions, `loyalty.reconciliation_failed`.
- [ ] Immutability trigger on `ll_journal_entry` and `ll_posting` (block UPDATE and DELETE).
- [ ] Liability report route.
- [ ] Metrics: structured log fields, counters; optional OpenTelemetry exporter.
- [ ] k6 scenarios: `earn-load` (20% duplicates, 5% reorder), `redeem-hot-account`, `mixed-soak` (30 min). Run the invariant checker at the end of each.
- [ ] Publish `docs/perf.md` (machine spec, versions, p50/p95/p99, throughput, violations = 0). Replace "target" with measured values in INTERVIEW_GUIDE.md.
- [ ] Optional: admin widget on the customer details page (balance, tier, recent entries).
- [ ] Demo script `scripts/demo.sh` + README GIF.
- [ ] Tag `v0.1.0`; optionally publish to npm.
- [ ] Write-up: "Designing idempotent, refund-safe loyalty points on Medusa" (blog or LinkedIn).
