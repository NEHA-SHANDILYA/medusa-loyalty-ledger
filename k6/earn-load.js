// k6 load test: earn path with deliberate duplicate and out-of-order events.
// Skeleton: the dev route and reconciliation endpoint land in M2 and M5 (see docs/TASKS.md).
//
// Run:
//   k6 run -e BASE_URL=http://localhost:9000 -e ADMIN_EMAIL=admin@test.dev -e ADMIN_PASSWORD=supersecret \
//          -e ORDERS_FILE=./k6/orders.json k6/earn-load.js
//
// ORDERS_FILE: JSON array of seeded, placed order ids, e.g. ["order_01...", ...] (from the seed script).
// Requires the Medusa app to run with LOYALTY_DEV_ROUTES=true.
//
// Pass condition (correctness): after the run, issued points == expected points for the
// unique orders sent, and the reconciler reports 0 invariant violations.

import http from "k6/http";
import { check, fail } from "k6";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://localhost:9000";
const DUP_RATE = Number(__ENV.DUP_RATE || 0.2); // 20% of sends are duplicates
const REFUND_RATE = Number(__ENV.REFUND_RATE || 0.05); // 5% get a refund event, sometimes before the earn

const orders = new SharedArray("orders", () => JSON.parse(open(__ENV.ORDERS_FILE || "./orders.json")));

const duplicatesSent = new Counter("loyalty_duplicates_sent");
const refundsSent = new Counter("loyalty_refunds_sent");
const emitLatency = new Trend("loyalty_emit_ms", true);

export const options = {
  scenarios: {
    earn: {
      executor: "ramping-arrival-rate",
      startRate: 20,
      timeUnit: "1s",
      preAllocatedVUs: 50,
      maxVUs: 200,
      stages: [
        { target: 100, duration: "1m" },
        { target: 200, duration: "3m" }, // PRD §6.3 target: ≥ 200 orders/s
        { target: 0, duration: "30s" },
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    // Emit latency only. Workflow execution latency comes from server logs and metrics
    // (loyalty_workflow_duration_ms), because the event is processed asynchronously.
    loyalty_emit_ms: ["p(95)<100"],
  },
};

export function setup() {
  // Medusa v2 admin auth: email/password → JWT (verify the route for the pinned version).
  const res = http.post(
    `${BASE_URL}/auth/user/emailpass`,
    JSON.stringify({ email: __ENV.ADMIN_EMAIL, password: __ENV.ADMIN_PASSWORD }),
    { headers: { "Content-Type": "application/json" } }
  );
  if (res.status !== 200) fail(`admin auth failed: ${res.status}`);
  return { token: res.json("token") };
}

function emit(token, body) {
  const res = http.post(`${BASE_URL}/admin/loyalty/_dev/order-events`, JSON.stringify(body), {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    tags: { event: body.event },
  });
  emitLatency.add(res.timings.duration);
  check(res, { "event accepted (202)": (r) => r.status === 202 });
}

export default function (data) {
  // Global iteration counter, so orders are spread evenly across all VUs.
  const orderId = orders[exec.scenario.iterationInTest % orders.length];

  // Out-of-order case: some refunds are sent *before* the earn event.
  const refund = Math.random() < REFUND_RATE;
  const refundFirst = refund && Math.random() < 0.5;

  if (refundFirst) {
    emit(data.token, { event: "payment.refunded", order_id: orderId, refund_ratio: 0.3 });
    refundsSent.add(1);
  }

  // `duplicate` asks the dev route to emit the same event n extra times back to back.
  const dup = Math.random() < DUP_RATE ? 1 + Math.floor(Math.random() * 3) : 0;
  if (dup) duplicatesSent.add(dup);
  emit(data.token, { event: "order.placed", order_id: orderId, duplicate: dup });

  if (refund && !refundFirst) {
    emit(data.token, { event: "payment.refunded", order_id: orderId, refund_ratio: 0.3 });
    refundsSent.add(1);
  }
}

export function teardown(data) {
  // TODO(M5): wait for queues to drain, then assert the ledger:
  //   GET /admin/loyalty/reconciliation → { violations: 0 }
  //   GET /admin/loyalty/reports/liability → issued == expected (computed by the seed script)
  const res = http.get(`${BASE_URL}/admin/loyalty/reconciliation`, {
    headers: { Authorization: `Bearer ${data.token}` },
  });
  check(res, {
    "reconciliation reachable": (r) => r.status === 200,
    "0 invariant violations": (r) => r.status === 200 && r.json("violations") === 0,
  });
}
