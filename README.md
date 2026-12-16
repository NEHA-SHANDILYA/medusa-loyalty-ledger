# medusa-loyalty-ledger

A loyalty points and tiers plugin for [Medusa v2](https://github.com/medusajs/medusa). It is built on a double-entry points ledger, so every balance can be audited and every point can be traced to the order that created it.

> **Status: design phase, in progress.** The docs below are the spec. Code lands milestone by milestone (see [docs/TASKS.md](docs/TASKS.md)). Nothing is published to npm yet.

## Why this exists

Most points systems start as a `points` column on the customer, and that works until real order traffic arrives: the same order event is delivered twice, a refund lands before the earn, two checkouts spend the same points, or a batch of points expires halfway through a redemption. This plugin is designed for those cases from the start:

- **The ledger is the source of truth.** Balances are derived from an append-only ledger, where every credit has a matching debit. Nothing is updated in place.
- **Earning is idempotent.** One order earns points exactly once, even when events are duplicated, retried or arrive out of order.
- **Refunds reverse points correctly**, including partial refunds and refunds that arrive after the points were spent.
- **Points expire in lots, oldest first (FIFO).** Redemptions burn the oldest points first, and an expiry run cannot race a redemption.
- **Earn and burn rules are configurable** as JSON ([json-rules-engine](https://github.com/CacheControl/json-rules-engine)), not hard-coded.
- **Tiers** (for example Silver, Gold, Platinum) are based on qualifying activity, and a tier can multiply the points a customer earns.
- **Every multi-step operation is a Medusa workflow with compensation** (the saga pattern), so a failure halfway through leaves the ledger balanced.

It complements Medusa's official [`@medusajs/loyalty-plugin`](https://github.com/medusajs/medusa/tree/develop/packages/plugins/loyalty), which covers gift cards and store credit. That plugin has no points or tiers. Here, customers burn points into an official **store credit account**, and the official plugin already handles applying store credit at checkout. See [PRD, section "Prior art & differentiation"](docs/PRD.md#4-prior-art--differentiation).

## Features (planned)

| Area | What you get |
| --- | --- |
| Ledger | Double-entry journal of entries and postings, signed integer points, per-entry zero-sum check, nightly reconciliation |
| Earning | `order.placed` subscriber that runs an idempotent workflow, with the rules engine computing the points |
| Redemption | Points to store credit through the official Loyalty Plugin, an `Idempotency-Key` header, and row-level locking |
| Reversal | `order.canceled` and `payment.refunded` handlers; target-state reconciliation per order |
| Expiry | Points lots with `expires_at`, FIFO burn, and a scheduled expiry job |
| Tiers | Rolling-window qualification, tier multipliers, and a downgrade grace period |
| Admin API | Rules CRUD with versioning, tiers, manual adjustments (double-entry), customer ledger view |
| Store API | Balance, tier, points expiring soon, history, redeem |
| Ops | Docker Compose (Postgres 16, Redis 7), k6 load tests, invariant checker |

## Quickstart (planned; not working yet)

```bash
# 1. infra
docker compose up -d            # postgres:16 on 5432, redis:7 on 6379

# 2. plugin dev loop (from this repo)
npm install
npx medusa plugin:publish       # publish to the local registry (yalc)
npx medusa plugin:develop       # rebuild and re-publish on change

# 3. in a Medusa app (npx create-medusa-app my-store)
npx medusa plugin:add medusa-loyalty-ledger
# add the plugin to `plugins` in medusa-config.ts, then:
npx medusa db:migrate

# 4. load test
k6 run k6/earn-load.js
```

## Docs

- [docs/PRD.md](docs/PRD.md): problem, requirements, data model, API, edge cases, milestones
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): diagrams, ledger invariants, idempotency and locking design
- [docs/TASKS.md](docs/TASKS.md): the milestone checklist
- [docs/INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md): how I walk through this project in an interview
- [src/README.md](src/README.md): source layout

## Stack

Node.js 22+, TypeScript, Medusa v2 (modules, workflows, subscribers, scheduled jobs, API routes), PostgreSQL 16, Redis 7 (event bus, workflow engine, locking), json-rules-engine, Jest, k6.

## Clean-room note

This is an independent, open-source design written from public Medusa docs and general ledger practice. It contains no code, data or business rules from any employer.

## License

[MIT](LICENSE) © 2026 Neha Shandilya
