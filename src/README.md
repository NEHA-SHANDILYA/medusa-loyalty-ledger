# src/

The layout follows the Medusa v2 plugin conventions (`npx create-medusa-app <name> --plugin`; see the Medusa docs, "Create a Plugin"). Medusa discovers most of these folders by convention, so the folder names matter. Empty folders hold a `.gitkeep` until their milestone lands ([docs/TASKS.md](../docs/TASKS.md)).

| Folder | What goes here | Medusa convention | Milestone |
| --- | --- | --- | --- |
| `modules/loyalty-ledger/` | The `loyalty_ledger` module: DML models (`models/`), `service.ts` (`LedgerService extends MedusaService({...})` plus posting, locking and lot methods), `index.ts` (`Module("loyalty_ledger", { service })`), generated `migrations/`, and the rules evaluator. **The only code that writes `ll_*` tables.** | Modules are isolated; other code resolves the service from the container or reads through Query and links. Migrations: `npx medusa plugin:db:generate`. | M1 |
| `modules/loyalty-ledger/ledger-types.ts` | Pure, framework-free types and invariant helpers (balanced entry check, FIFO lot allocation). Already sketched; unit-testable without a database. | n/a | M1 |
| `workflows/` | `earn-points-for-order.ts`, `redeem-points.ts`, `reconcile-order-points.ts`, `adjust-points.ts`, exported from `workflows/index.ts`. | `createWorkflow` / `createStep` from `@medusajs/framework/workflows-sdk`; compensation is the step's second function. | M2–M4 |
| `workflows/steps/` | One file per step. Each side-effecting step calls exactly **one** ledger service method (one DB transaction) and has a compensation that posts a mirror entry. | `new StepResponse(output, compensationInput)` | M2–M4 |
| `workflows/hooks/` | Handlers for core workflow hooks if needed (e.g. `completeCartWorkflow.hooks.validate` to block checkout when an account is negative). | Workflow hooks | M4 (optional) |
| `subscribers/` | `order-placed.ts`, `order-canceled.ts`, `payment-refunded.ts`. Thin: derive the idempotency key and run the workflow. | Default-export handler + `export const config: SubscriberConfig = { event }` | M2, M4 |
| `jobs/` | `expire-points.ts`, `notify-expiring.ts`, `tier-maintenance.ts`, `reconcile-ledger.ts`. | Default-export function + `export const config = { name, schedule }` (cron) | M3–M5 |
| `api/store/customers/me/loyalty/` | Shopper routes: balance, entries, redemptions. `/store/customers/me/*` requires an authenticated customer (`req.auth_context.actor_id`). | File-based routing: `route.ts` exporting `GET` / `POST` | M2–M3 |
| `api/admin/loyalty/` | Admin routes: accounts, adjustments, rules, simulate, tiers, reports, reconciliation, dev-only event emitter. | Same; admin auth is applied to `/admin/*` | M2–M5 |
| `api/middlewares.ts` | Zod validation (`validateAndTransformBody`), `Idempotency-Key` header check. | `defineMiddlewares` from `@medusajs/framework/http` | M2 |
| `links/` | `customer-loyalty-account.ts` (Customer ↔ `ll_account`), `order-loyalty-state.ts` (Order ↔ `ll_order_state`). | `defineLink(...)` from `@medusajs/framework/utils` | M1, M4 |
| `admin/` | Optional Medusa Admin widget (customer page: balance, tier, recent entries). | Admin SDK widgets | M5 (stretch) |

## Rules for contributors (mostly for future me)

1. Never write `ll_posting` or `ll_journal_entry` outside `LedgerService`.
2. Never hold a DB lock across workflow steps. Lock → check → write happens inside one service method.
3. Idempotency keys come from business identity (order id, lot id, client key), never `randomUUID()` per attempt.
4. Compensation posts a reversing entry. It never deletes or updates ledger rows.
5. Points are integers (`bigint` in the DB, `number` guarded by `Number.isSafeInteger` in TS). Money goes through `MathBN`.
6. Do not import `@medusajs/loyalty-plugin` outside the single adapter file (`workflows/adapters/official-store-credit.ts`, M3).
