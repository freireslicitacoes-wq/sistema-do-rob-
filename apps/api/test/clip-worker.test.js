import test from "node:test";
import assert from "node:assert/strict";
import { createClipWorker } from "../src/clip-worker.js";

test("worker leaves queue idle when no job is available", async () => {
  const worker = createClipWorker({ database: { query: async () => ({ rows: [] }) } });
  assert.deepEqual(await worker.runOnce(), { status: "idle" });
});

test("worker does not claim a job when its primary engine is unvalidated, even if a fallback is validated", async () => {
  const calls = [];
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222",
    primary_engine: "chopify", source_asset_id: "33333333-3333-4333-8333-333333333333",
    attempt_count: 1, max_clips: 5, min_score: "8.0", options: {}
  };
  const database = { query: async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("FOR UPDATE SKIP LOCKED")) {
      return values[3].includes(job.primary_engine) ? { rows: [job] } : { rows: [] };
    }
    return { rows: [{ id: job.id }] };
  }};
  let fallbackCalled = false;
  const worker = createClipWorker({
    database,
    engines: { peakcut: { validated: true, run: async () => { fallbackCalled = true; } } }
  });
  const result = await worker.runOnce();
  assert.deepEqual(result, { status: "idle" });
  assert.equal(fallbackCalled, false);
  assert.equal(calls.length, 1, "an unvalidated primary must not be claimed or completed");
  assert.match(calls[0].sql, /primary_engine = ANY\(\$4::text\[\]\)/);
  assert.deepEqual(calls[0].values[3], ["peakcut"]);
});

test("worker sends a validated primary output to review_pending", async () => {
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222",
    primary_engine: "chopify", source_asset_id: "33333333-3333-4333-8333-333333333333",
    attempt_count: 1, max_clips: 2, min_score: "8.0", options: {}
  };
  const calls = [];
  const database = { query: async (sql, values) => {
    calls.push({ sql, values });
    return sql.includes("FOR UPDATE SKIP LOCKED") ? { rows: [job] } : { rows: [{ id: job.id }] };
  }};
  const worker = createClipWorker({
    database,
    engines: { chopify: { validated: true, run: async () => ({ status: "succeeded", clips: ["/safe/clip.mp4"] }) } }
  });
  const result = await worker.runOnce();
  assert.equal(result.status, "review_pending");
  assert.match(calls[1].sql, /lease_token = \$2::uuid/);
  assert.equal(calls[1].values[2], "review_pending");
});

test("worker heartbeat extends only the lease still owned by its token", async () => {
  const calls = [];
  const database = { query: async (sql, values) => {
    calls.push({ sql, values });
    return { rows: [{ id: values[0] }] };
  }};
  const worker = createClipWorker({ database, leaseSeconds: 120 });
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222"
  };
  assert.equal(await worker.heartbeat(job), true);
  assert.match(calls[0].sql, /lease_token = \$2::uuid/);
  assert.match(calls[0].sql, /lease_expires_at = now\(\)/);
  assert.deepEqual(calls[0].values, [job.id, job.lease_token, 120]);
});

test("worker heartbeat reports lost ownership without changing another worker lease", async () => {
  const database = { query: async () => ({ rows: [] }) };
  const worker = createClipWorker({ database });
  assert.equal(await worker.heartbeat({
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222"
  }), false);
});

test("worker renews its lease while a long engine run is active", async () => {
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222",
    primary_engine: "chopify", source_asset_id: "33333333-3333-4333-8333-333333333333",
    attempt_count: 1, max_clips: 1, min_score: "8.0", options: {}
  };
  const calls = [];
  const database = { query: async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("FOR UPDATE SKIP LOCKED")) return { rows: [job] };
    if (sql.includes("lease_expires_at = now()")) return { rows: [{ id: job.id }] };
    return { rows: [{ id: job.id }] };
  }};
  const worker = createClipWorker({
    database, leaseSeconds: 1,
    engines: { chopify: { validated: true, run: async () => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return { status: "succeeded", clips: ["/safe/clip.mp4"] };
    }}}
  });
  const result = await worker.runOnce();
  assert.equal(result.status, "review_pending");
  assert.ok(calls.some(call => call.sql.includes("lease_expires_at = now()")), "heartbeat should renew the lease during processing");
});

test("worker does not save engine output after heartbeat confirms lease loss", async () => {
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    lease_token: "22222222-2222-4222-8222-222222222222",
    primary_engine: "chopify", source_asset_id: "33333333-3333-4333-8333-333333333333",
    attempt_count: 1, max_clips: 1, min_score: "8.0", options: {}
  };
  const calls = [];
  const database = { query: async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("FOR UPDATE SKIP LOCKED")) return { rows: [job] };
    if (sql.includes("lease_expires_at = now()")) return { rows: [] };
    return { rows: [{ id: job.id }] };
  }};
  const worker = createClipWorker({
    database, leaseSeconds: 1,
    engines: { chopify: { validated: true, run: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })}}
  });
  const result = await worker.runOnce();
  assert.equal(result.status, "lease_lost");
  assert.equal(calls.some(call => call.sql.includes("SET status = $3")), false, "lost worker must not write a completion");
});
