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

async function loop() {
  console.log(`[${workerId}] worker iniciado; aguardando validação do Chopify.`);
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
