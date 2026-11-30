import { createDatabase } from "./db.js";
import { createClipWorker } from "./clip-worker.js";
import { createChopifyEngine } from "./clip-engines/chopify.js";

const database = createDatabase({
  connectionString: process.env.DATABASE_URL,
  max: 2
});
const workerId = process.env.CLIP_WORKER_ID || `clip-worker-${process.pid}`;
const engine = createChopifyEngine({ database });
const engines = { chopify: { validated: false, run: engine.run } };
const worker = createClipWorker({ database, workerId, engines, leaseSeconds: 300 });
let stopping = false;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { stopping = true; });
}

async function recoverExpiredLeases() {
  return database.transaction(async tx => {
    const result = await tx.query(
      `WITH expired AS (
         SELECT id, attempt_count
           FROM clip_jobs
          WHERE status = 'running'
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at < now()
          FOR UPDATE SKIP LOCKED
       ), attempts AS (
         UPDATE clip_job_attempts a
            SET status = 'timed_out',
                error_code = 'worker_lease_expired',
                error_summary = 'O worker anterior perdeu a lease; a tarefa será retomada com uma nova tentativa.',
                finished_at = now()
           FROM expired e
          WHERE a.clip_job_id = e.id
            AND a.attempt_number = e.attempt_count
            AND a.status = 'started'
          RETURNING a.id
       ), requeued AS (
         UPDATE clip_jobs j
            SET status = 'queued', claimed_by = NULL, lease_token = NULL,
                lease_expires_at = NULL, heartbeat_at = NULL,
                last_error = 'Lease anterior expirou; tarefa recolocada na fila.',
                updated_at = now()
           FROM expired e
          WHERE j.id = e.id
          RETURNING j.id
       )
       SELECT (SELECT count(*) FROM requeued)::int AS requeued_count,
              (SELECT count(*) FROM attempts)::int AS timed_out_attempts`
    );
    return result.rows[0];
  });
}

async function loop() {
  const recovered = await recoverExpiredLeases();
  console.log(`[${workerId}] worker iniciado; tarefas recuperadas: ${recovered.requeued_count}. Aguardando validação do Chopify.`);
  while (!stopping) {
    try {
      const registry = await database.query(
        "SELECT enabled, validation_status FROM clip_engine_registry WHERE engine_name='chopify'"
      );
      const record = registry.rows[0];
      engines.chopify.validated = record?.enabled === true &&
        record?.validation_status === "validated";
      if (!engines.chopify.validated) {
        await sleep(5000);
        continue;
      }
      const result = await worker.runOnce();
      if (result.status === "idle") await sleep(2000);
      else console.log(`[${workerId}] ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`[${workerId}] erro operacional:`, error?.message || error);
      await sleep(5000);
    }
  }
}

try {
  const lock = await database.withAdvisoryLock(741903112, loop);
  if (!lock.acquired) {
    console.error("Outro worker já possui o bloqueio exclusivo; esta instância será encerrada.");
    process.exitCode = 1;
  }
} finally {
  await database.close();
}
