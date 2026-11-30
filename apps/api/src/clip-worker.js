import { randomUUID } from "node:crypto";

const LEASE_SECONDS = 300;

export function createClipWorker({
  database,
  workerId = "clip-worker",
  engines = {},
  leaseSeconds = LEASE_SECONDS
}) {
  if (!database?.query) throw new Error("database.query é obrigatório.");

  async function claimNext() {
    const availableEngines = Object.entries(engines)
      .filter(([, engine]) => engine?.validated === true && typeof engine.run === "function")
      .map(([name]) => name);
    if (availableEngines.length === 0) return null;

    const token = randomUUID();
    const result = await database.query(
      `WITH candidate AS (
         SELECT id FROM clip_jobs
          WHERE status = 'queued'
            AND primary_engine = ANY($4::text[])
          ORDER BY created_at, id
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       ), claimed AS (
         UPDATE clip_jobs j
            SET status = 'running', claimed_by = $1, lease_token = $2::uuid,
                lease_expires_at = now() + ($3::text || ' seconds')::interval,
                heartbeat_at = now(), started_at = COALESCE(started_at, now()),
                active_engine = primary_engine, attempt_count = attempt_count + 1,
                updated_at = now()
           FROM candidate c
          WHERE j.id = c.id
          RETURNING j.*
       ), attempt AS (
         INSERT INTO clip_job_attempts (clip_job_id, engine_name, attempt_number, status)
         SELECT id, primary_engine, attempt_count, 'started' FROM claimed
         RETURNING id
       )
       SELECT claimed.*, (SELECT id FROM attempt) AS attempt_id
         FROM claimed`,
      [workerId, token, leaseSeconds, availableEngines]
    );
    return result.rows[0] || null;
  }

  async function heartbeat(job) {
    const result = await database.query(
      `UPDATE clip_jobs
          SET lease_expires_at = now() + ($3::text || ' seconds')::interval,
              heartbeat_at = now(), updated_at = now()
        WHERE id = $1::uuid AND lease_token = $2::uuid AND status = 'running'
        RETURNING id`,
      [job.id, job.lease_token, leaseSeconds]
    );
    return result.rows.length === 1;
  }

  async function finish(job, outcome) {
    const success = outcome?.status === "succeeded" &&
      Array.isArray(outcome.clips) && outcome.clips.length > 0;
    const attemptStatus = success ? "succeeded" : "failed";
    const jobStatus = success ? "review_pending" : "needs_attention";
    const result = await database.query(
      `WITH owned AS (
         UPDATE clip_jobs
            SET status = $3, result_summary = $4::jsonb,
                last_error = $5, finished_at = now(), updated_at = now(),
                lease_expires_at = NULL, heartbeat_at = now()
          WHERE id = $1::uuid AND lease_token = $2::uuid AND status = 'running'
          RETURNING id, attempt_count
       ), attempt AS (
         UPDATE clip_job_attempts a
            SET status = $6, output_manifest = $4::jsonb,
                error_code = CASE WHEN $6 = 'failed' THEN 'engine_failed' END,
                error_summary = $5, finished_at = now()
           FROM owned o
          WHERE a.clip_job_id = o.id AND a.attempt_number = o.attempt_count
          RETURNING a.id
       )
       SELECT owned.id FROM owned`,
      [job.id, job.lease_token, jobStatus,
       JSON.stringify(outcome || {}), success ? null : String(outcome?.message || "Motor não confirmou cortes válidos."),
       attemptStatus]
    );
    return result.rows.length === 1;
  }

  async function runOnce() {
    const job = await claimNext();
    if (!job) return { status: "idle" };

    const engine = engines[job.primary_engine];
    if (!engine || engine.validated !== true || typeof engine.run !== "function") {
      await finish(job, {
        status: "unavailable",
        message: `Motor principal "${job.primary_engine}" ainda não está instalado e validado. Nenhum motor reserva será acionado sem validação.`
      });
      return { status: "needs_attention", job_id: job.id, reason: "primary_engine_unavailable" };
    }

    const controller = new AbortController();
    let leaseLost = false;
    let heartbeatInProgress = false;
    const heartbeatTimer = setInterval(async () => {
      if (heartbeatInProgress || leaseLost) return;
      heartbeatInProgress = true;
      try {
        if (!await heartbeat(job)) {
          leaseLost = true;
          controller.abort(new Error("O worker perdeu a propriedade desta tarefa."));
        }
      } catch {
        // A falha ao renovar torna a propriedade incerta: interrompe o motor e
        // não grava resultado, evitando concluir uma tarefa possivelmente retomada.
        leaseLost = true;
        controller.abort(new Error("Não foi possível confirmar a propriedade da tarefa."));
      } finally {
        heartbeatInProgress = false;
      }
    }, Math.max(1000, Math.floor(leaseSeconds * 1000 / 3)));

    try {
      const outcome = await engine.run({
        job_id: job.id,
        source_asset_id: job.source_asset_id,
        max_clips: job.max_clips,
        min_score: Number(job.min_score),
        options: job.options || {},
        signal: controller.signal
      });
      if (leaseLost) return { status: "lease_lost", job_id: job.id };
      const saved = await finish(job, outcome);
      return { status: saved ? (outcome.status === "succeeded" ? "review_pending" : "needs_attention") : "lease_lost", job_id: job.id };
    } catch (error) {
      if (leaseLost) return { status: "lease_lost", job_id: job.id };
      const saved = await finish(job, { status: "failed", message: error?.message || "Falha não identificada no motor." });
      return { status: saved ? "needs_attention" : "lease_lost", job_id: job.id };
    } finally {
      clearInterval(heartbeatTimer);
    }
  }

  return { claimNext, heartbeat, runOnce };
}
