import { spawn } from "node:child_process";
import { basename, resolve } from "node:path";

function localAssetPath(reference, root) {
  if (typeof reference !== "string" || !reference.startsWith("local://")) {
    throw new Error("O arquivo de origem não está no armazenamento local autorizado.");
  }
  const name = reference.slice("local://".length);
  if (!name || name !== basename(name) || name.includes("\\") || name === "." || name === "..") {
    throw new Error("Referência de mídia inválida; processamento bloqueado.");
  }
  return resolve(root, name);
}

export function createChopifyEngine({ database, env = process.env }) {
  const mediaRoot = resolve(env.MEDIA_STORAGE_DIR || "/data/media");
  const outputRoot = resolve(env.CLIPS_STORAGE_DIR || "/data/clips");
  const chopifyDir = env.CHOPIFY_DIR || "/opt/chopify";
  const python = env.CHOPIFY_PYTHON || "/opt/chopify/.venv/bin/python";
  const adapter = env.CHOPIFY_ADAPTER || "/app/apps/clipper/run_chopify.py";

  async function run(job) {
    const asset = await database.query(
      "SELECT storage_reference, status FROM media_assets WHERE id=$1::uuid",
      [job.source_asset_id]
    );
    const row = asset.rows[0];
    if (!row || !["imported", "ready"].includes(row.status)) {
      throw new Error("Vídeo de origem não encontrado ou não está pronto para processamento.");
    }
    const source = localAssetPath(row.storage_reference, mediaRoot);
    if (job.signal?.aborted) throw new Error("Processamento cancelado antes de iniciar.");

    const args = [
      adapter, "--source", source, "--media-root", mediaRoot,
      "--output-root", outputRoot, "--chopify-dir", chopifyDir,
      "--python", python, "--max-clips", String(job.max_clips),
      "--min-score", String(job.min_score)
    ];
    return await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("python3", args, {
        cwd: "/app",
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let killTimer = null;
      const terminate = () => {
        try { process.kill(-child.pid, "SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          try { process.kill(-child.pid, "SIGKILL"); } catch {}
        }, 5000);
        killTimer.unref?.();
      };
      const onAbort = () => terminate();
      if (job.signal?.aborted) terminate();
      else job.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-1000000); });
      child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-30000); });
      child.on("error", error => {
        if (settled) return;
        settled = true;
        job.signal?.removeEventListener("abort", onAbort);
        if (killTimer) clearTimeout(killTimer);
        rejectPromise(error);
      });
      child.on("close", code => {
        if (settled) return;
        settled = true;
        job.signal?.removeEventListener("abort", onAbort);
        if (killTimer) clearTimeout(killTimer);
        if (job.signal?.aborted) {
          rejectPromise(new Error("O worker interrompeu o Chopify porque perdeu a propriedade da tarefa."));
          return;
        }
        try {
          const result = JSON.parse(stdout.trim());
          if (code !== 0 || result.status !== "succeeded") {
            resolvePromise({
              ...result,
              status: "failed",
              message: result.message || stderr.slice(-2000) || "O Chopify não confirmou cortes válidos."
            });
            return;
          }
          resolvePromise(result);
        } catch {
          resolvePromise({
            status: "failed",
            message: "O adaptador não retornou um resultado JSON válido.",
            return_code: code,
            stderr_tail: stderr.slice(-2000)
          });
        }
      });
    });
  }

  return { run };
}
