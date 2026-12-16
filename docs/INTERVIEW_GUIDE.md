# Interview guide

How I present this project. All numbers are **targets until measured** (M5 replaces them with k6 results from `docs/perf.md`). Never quote a target as a measurement.

---

## 1. 60-second pitch

> "At work I built a unified loyalty program from scratch: rules engine, ledger-style data model, and earn and redeem across channels. It had to stay correct when the same order event arrived twice or out of order. I can't share that code, so I rebuilt the core ideas clean-room as an open-source plugin for Medusa, an open-source commerce platform with about 38k GitHub stars.
>
> It's a double-entry points ledger. Every point moves between two accounts, so the books always sum to zero and every balance can be audited. Earning is idempotent per order through a unique key in Postgres, not just a Redis check. Refunds reverse points by converging the order to a target state, so duplicate or out-of-order refunds can't over-reverse. Points expire in lots and are burned oldest first, and redemption is a saga: it debits points, then credits Medusa's official store credit, and compensates by posting a reversing entry if the second half fails.
>
> I load-test it with k6 by deliberately injecting duplicate events, and the pass condition is zero invariant violations."

## 2. Three-minute walkthrough (with ARCHITECTURE.md open)

1. **Problem (20 s).** The tutorial version is a `points` column with read-modify-write. Show the six failure modes: duplicates, lost updates, refunds, out-of-order delivery, expiry, audit.
2. **Data model (40 s).** `journal_entry` (with a unique `idempotency_key`) → `posting` (signed amounts, sum 0) → `account` (customer + system). `lot` + `lot_allocation` for expiry and exact reversal. `order_state` as the per-order convergence point.
3. **Earn flow (40 s).** Walk the sequence diagram. Point at the one transaction: lock order state → lock account → `INSERT … ON CONFLICT DO NOTHING` → postings, lot, balance. "Locks never span workflow steps."
4. **Redeem saga (30 s).** Debit with FIFO lots → official store credit. On failure, compensate with a mirror entry, not a delete. Idempotency-Key with a request hash.
5. **Refund convergence (30 s).** `target = floor(gross × (basis − refunded) / basis)`, `delta = target − net`. Key = `order:{id}:target:{n}`. Refund before earn just stores `refunded_amount`.
6. **Proof (20 s).** Invariants I1–I8, property tests, the reconciler, and the k6 scenario with 20% duplicates where issued points must equal the expected total exactly.

## 3. STAR story (real work, generic wording)

- **Situation.** At my current company I own the loyalty program for a customer-engagement platform used by multi-outlet food and beverage brands. Guests earn and redeem across several sales channels, and order events reach us from different integrations, so the same order can arrive twice or out of order.
- **Task.** Build one points and tier balance per guest across every channel, with brand-specific reward logic, and never double-credit or lose points.
- **Action.**
  - I designed a ledger-style data model: points movements are recorded, never overwritten, so any balance can be explained.
  - I made earning idempotent on the order's identity.
  - I turned per-brand reward logic (points, cashback, tiers, item-level rewards) into configurable rules, so new brands launch through configuration rather than code.
  - I handled replays and late events explicitly instead of hoping they wouldn't happen.
- **Result.** It is live with major multi-outlet brands. New brands onboard through configuration. *(Add real, approved numbers here: brands or outlets live, events per day, p95, "0 double credits since launch". Do not invent them.)*
- **Bridge.** "This open-source project is the clean-room version of those ideas, plus things I would do differently now: strict double-entry, FIFO expiry lots, and a target-state model for refunds."

Never mention client names, internal schemas or internal numbers that are not public.

## 4. Likely questions and strong answers

**1. Why not just a balance column?**
A balance column holds the answer and throws away the working. It can't explain itself, it's vulnerable to lost updates under concurrency, it can't do expiry (you need to know *which* points are old), and undoing a mistake means another mutation. I do keep a cached `balance` on the account for fast reads, but it's a projection: it is written only by the posting function, in the same transaction as the postings, and the reconciler verifies it against the ledger.

**2. Why double-entry and not just an append-only log of +/− rows?**
The official Medusa store credit uses a single-entry log, and that's fine for its purpose. Double-entry adds a cheap mechanical check (every entry sums to zero) and gives you the liability report for free, because system accounts show issued, redeemed and expired points. Any bug that creates or destroys points breaks the sum, so it can't stay silent.

**3. How exactly is earning idempotent?**
Two layers. Medusa workflows run with `transactionId = earn:order:{id}` and the `idempotent` option, which short-circuits most duplicates. The real guarantee is `UNIQUE(idempotency_key)` on the journal entry with `INSERT … ON CONFLICT DO NOTHING`. The key comes from the order id, never from a random UUID per attempt, because a random id makes every retry look new.

**4. What if Redis dies?**
Redis carries the event bus, the workflow engine and the optional lock. If it dies, events and in-flight workflow orchestration stall, but **correctness doesn't depend on Redis**: uniqueness and balance checks are Postgres constraints and row locks. When it's back, the reconciler scans recent orders without an `order_state` row and backfills the earn through the same idempotent path. Redemptions fail fast with 503 rather than risk anything.

**5. Two redemptions for the same customer at the same moment?**
Both enter `debitWithLots`. The first takes `SELECT … FOR UPDATE` on the account row; the second waits. The first commits, and the second re-reads the balance under the lock and either succeeds or gets "insufficient points". If they share an Idempotency-Key, the unique constraint on `ll_redemption` makes the second a replay. The optional Redis lock just makes the double click fail fast.

**6. Why row locks and not optimistic concurrency (version column)?**
Contention is per customer and low, the transactions are short, and pessimistic locking makes the check-then-write obviously correct. Optimistic locking needs retry loops that are easy to get subtly wrong. Medusa's own store-credit debit made the same choice, locking in sorted order to avoid deadlocks. I'd switch if profiling showed lock waits dominating.

**7. Why not SERIALIZABLE isolation?**
It would work, but every write path then needs retry-on-serialization-failure, and under load you get retry storms that are hard to reason about. READ COMMITTED with explicit row locks on exactly the rows that matter is more predictable and easier to explain.

**8. A refund arrives before the earn. What happens?**
Both workflows first upsert and lock the same `ll_order_state` row, so they serialize. The refund records `refunded_amount` and stops, because there's nothing to reverse yet. The earn then reads the refunded amount under the same lock and posts only the net points. Whatever the arrival order, the final ledger is the same.

**9. A partial refund after the customer already spent the points?**
A clawback is still owed. It takes from the order's own lot first, then FIFO from other lots. If there aren't enough points, the store's policy decides: `allow` lets the balance go negative and blocks redemptions until it recovers; `write_off` posts the shortfall to `system:writeoff`. Either way the books balance and it's visible in reporting.

**10. How does expiry interact with a redemption in flight?**
Both lock the same account row, so they serialize. Redemption picks lots `WHERE expires_at > now()` under the lock, and expiry re-checks `points_remaining` under the lock. A point can't be both redeemed and expired. If the redemption is later compensated after its lot expired, the points return to that lot and the next expiry run expires them, which is visible in the audit trail.

**11. What is the saga, and why compensate with an entry instead of deleting?**
Redemption has two writes in two modules (our ledger and the official store credit), so there is no single database transaction. Each step has a compensation function. If crediting store credit fails, our debit step is compensated by a mirror entry keyed `comp:{entry_id}`. Deleting would rewrite history and break audit and replay. The official plugin deletes its own transaction on compensation, which is acceptable for its scope.

**12. How do you guarantee the event is emitted only if the ledger write committed? (Outbox?)**
Inside workflows, `emitEventStep` events are grouped and released after the workflow succeeds (verify the exact semantics for subscriber-triggered runs). That covers most of the dual-write problem. What it doesn't cover (a crash after commit, before the release) is caught by the reconciler, and consumers of `loyalty.*` events must be idempotent on `entry_id`. A dedicated outbox table is the next step if delivery guarantees need to be stronger.

**13. How do the rules work, and how do you stop a bad rule from giving away points?**
Rules are json-rules-engine JSON evaluated as a pure function of order facts at order time, so results are deterministic and replayable. The safety rails: draft → simulate → activate, a per-order cap, immutable versions, and `rule_version_ids` on every entry, so I can find and reverse exactly the points a bad rule issued.

**14. How would you scale to 10× or 100×?**
- Partition `ll_posting` by month, since it's append-only and range-friendly.
- Shard hot system accounts, or stop caching their balances.
- Keep customer-level locking; it already scales horizontally because contention is per customer.
- Run more Medusa worker instances (worker mode) for subscribers and jobs.
- Make the reconciler incremental from a checkpoint.
- If a single Postgres becomes the limit, shard by customer id; the ledger has no cross-customer transactions except system accounts, which already shard.

**15. What breaks first under load?**
My guess, to be confirmed with k6: the `system:issued` row if I cache its balance, since every earn would touch it. That's why the default is to not cache system balances. Next would be connection pool saturation from long-running workflow steps.

**16. Why Medusa instead of a standalone NestJS service?**
A standalone service has to rebuild orders, customers, events, retries and an admin API. Medusa gives me modules, workflows with compensation, subscribers, jobs and Query, so the code is about ledger correctness. Real stores can also install it. The design (ledger, idempotency, sagas) transfers directly to a standalone service, and I can explain that mapping.

**17. How is this different from Medusa's own tutorial and Loyalty Plugin?**
The tutorial is a balance column with read-then-update, no dedupe, and no refunds, expiry or tiers. It's meant to teach the framework, not to run a loyalty program. The official Loyalty Plugin does gift cards and store credit, and no points. I complement it: points burn into its store credit, and it handles checkout.

**18. How do you test it?**
- Unit tests for the rules evaluator and the posting function.
- Property-based tests (fast-check): thousands of random earn, redeem, refund and expire sequences, checking invariants after each.
- Integration tests with `@medusajs/test-utils` against real Postgres.
- Race tests (N parallel redemptions on one account).
- Fault injection (fail the store credit step).
- k6 with duplicates and reordering, where the pass condition is that issued points equal the expected total exactly.

**19. What would you do differently in production?**
- Outbox table for `loyalty.*` events.
- OpenTelemetry tracing across subscriber → workflow → DB.
- Immutability trigger plus restricted DB grants.
- An admin UI with four-eyes approval for large adjustments.
- Points pending until the return window closes.
- Monthly partitioning.

## 5. Whiteboard diagram (draw in under 2 minutes)

```
   order.placed / payment.refunded / order.canceled          POST /redemptions (Idempotency-Key)
                 │  (at least once)                                   │
                 ▼                                                    ▼
          [ subscriber ] ──► [ workflow: idempotent, transactionId=key ] ◄──
                                    │ pure                │ 1 DB tx per step
                                    ▼                     ▼
                             [ rules engine ]   ┌──────── Postgres ────────┐
                                                │ order_state  (FOR UPDATE)│
                                                │ account      (FOR UPDATE)│
                                                │ journal_entry UNIQUE key │
                                                │ postings  Σ = 0          │
                                                │ lots FIFO / allocations  │
                                                └──────────┬───────────────┘
                                                           │ redeem saga
                                                           ▼
                                           [ official store credit ] ─► checkout
   compensation = mirror entry, never delete      reconciler: Σ=0, balance=Σpostings, backfill
```

## 6. Numbers to quote (targets until measured)

| Metric | Target | Status |
| --- | --- | --- |
| Earn workflow p95 | ≤ 150 ms | target |
| Balance read p95 | ≤ 30 ms | target |
| Redemption p95 | ≤ 300 ms | target |
| Sustained earn throughput (1 instance) | ≥ 200 orders/s | target |
| Duplicate events injected in the load test | 20% | design |
| Double credits under that load | 0 (pass condition) | design |
| Invariant violations after a 30-min soak | 0 (pass condition) | design |
| Parallel redemptions on one account | 50, zero overspend | design |

Say: "My target was X; I measured Y on [machine]." Only quote Y after M5.

## 7. What to demo (5 minutes)

1. `docker compose up -d`, then start the test Medusa app with the plugin.
2. Place an order in the storefront or via the API, then `GET /store/customers/me/loyalty` shows the points and the lot expiry.
3. Fire the same `order.placed` 10× through the dev route → still one entry. Show `ll_journal_entry` with its unique key.
4. Partial refund in the admin → REVERSAL entry, target math in the log. Fire the refund event again → nothing happens.
5. Redeem with an Idempotency-Key twice → one redemption; store credit visible in the official Store Credits page.
6. Flip a fault flag to make the store credit step fail → points restored by a compensation entry.
7. Run the reconciler → "0 violations"; show the k6 summary.
