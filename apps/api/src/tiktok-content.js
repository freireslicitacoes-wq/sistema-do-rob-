import { createReadStream } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { basename, resolve, relative, isAbsolute, sep, extname } from "node:path";

const API = "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/";
const MAX_CHUNK = 64 * 1024 * 1024;
const MIN_CHUNK = 5 * 1024 * 1024;

function localPath(root, reference) {
  if (typeof reference !== "string" || !reference.startsWith("local://")) {
    throw Object.assign(new Error("Este vídeo não está armazenado localmente e não pode ser enviado por este fluxo."), { statusCode: 422 });
  }
  const name = reference.slice(8);
  if (!name || name !== basename(name) || name.includes("\\") || name === "." || name === "..") {
    throw Object.assign(new Error("Referência de arquivo inválida."), { statusCode: 422 });
  }
  const target = resolve(root, name);
  const rel = relative(resolve(root), target);
  if (!rel || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) {
    throw Object.assign(new Error("Caminho de vídeo inválido."), { statusCode: 422 });
  }
  return target;
}

async function apiJson(url, token, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error?.code && data.error.code !== "ok") {
    const error = new Error("TikTok recusou a preparação do envio. Código: " + String(data.error?.code || response.status));
    error.statusCode = response.status === 429 ? 429 : response.status >= 500 ? 502 : 422;
    error.logId = data.error?.log_id || data.error?.logid || null;
    throw error;
  }
  return data.data || {};
}

export function createTikTokContent({ database, oauth, directory = "./var/media" }) {
  async function uploadDraft(assetId) {
    if (!oauth?.configured) throw Object.assign(new Error("Conecte uma conta TikTok antes de enviar vídeos."), { statusCode: 409 });
    const found = await database.query(
      `SELECT id, original_name, storage_reference, mime_type, file_size_bytes
         FROM media_assets
        WHERE id=$1::uuid AND status IN ('imported','ready') AND storage_state='active'
        LIMIT 1`, [assetId]
    );
    const asset = found.rows[0];
    if (!asset) throw Object.assign(new Error("Vídeo não encontrado ou indisponível."), { statusCode: 404 });
    const path = localPath(directory, asset.storage_reference);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw Object.assign(new Error("O arquivo não é um vídeo local regular."), { statusCode: 422 });
    const file = await stat(path);
    if (!file.size || file.size !== Number(asset.file_size_bytes)) throw Object.assign(new Error("O tamanho do arquivo não confere com o cadastro da biblioteca."), { statusCode: 409 });
    const ext = extname(asset.original_name || "").toLowerCase();
    const allowedFormats = {
      ".mp4": "video/mp4",
      ".m4v": "video/mp4",
      ".mov": "video/quicktime",
      ".webm": "video/webm"
    };
    const mime = allowedFormats[ext];
    if (!mime || (asset.mime_type && asset.mime_type !== mime)) {
      throw Object.assign(new Error("Formato não aceito pelo TikTok para envio. Use MP4, MOV ou WebM com o tipo de arquivo correspondente."), { statusCode: 415 });
    }

    const account = await database.query(
      "SELECT open_id FROM tiktok_accounts ORDER BY connected_at DESC LIMIT 1"
    );
    const openId = account.rows[0]?.open_id;
    if (!openId) throw Object.assign(new Error("Nenhuma conta TikTok conectada."), { statusCode: 409 });
    const token = await oauth.getAccessToken(openId);

    // Reserva atômica: limita a cinco envios em 24h e evita duplicar o mesmo vídeo.
    const reservation = await database.query(
      `WITH lock AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(731904221)
       ), recent AS MATERIALIZED (
         SELECT count(*)::int AS total
           FROM tiktok_uploads CROSS JOIN lock
          WHERE open_id=$1 AND created_at > now()-interval '24 hours'
            AND status IN ('reserved','uploaded_to_inbox')
       ), duplicate AS MATERIALIZED (
         SELECT EXISTS (
           SELECT 1 FROM tiktok_uploads CROSS JOIN lock
            WHERE open_id=$1 AND media_asset_id=$2::uuid
              AND created_at > now()-interval '24 hours'
              AND status IN ('reserved','uploaded_to_inbox')
         ) AS found
       )
       INSERT INTO tiktok_uploads(media_asset_id,open_id,status)
       SELECT $2::uuid,$1,'reserved'
         FROM recent,duplicate,lock
        WHERE recent.total < 5 AND NOT duplicate.found
       RETURNING id`,
      [openId, asset.id]
    );
    if (!reservation.rows.length) {
      const usage = await database.query(
        `SELECT count(*) FILTER (WHERE status IN ('reserved','uploaded_to_inbox'))::int AS recent,
                EXISTS (SELECT 1 FROM tiktok_uploads
                         WHERE open_id=$1 AND media_asset_id=$2::uuid
                           AND created_at > now()-interval '24 hours'
                           AND status IN ('reserved','uploaded_to_inbox')) AS duplicate
           FROM tiktok_uploads
          WHERE open_id=$1 AND created_at > now()-interval '24 hours'`,
        [openId, asset.id]
      );
      if (usage.rows[0]?.duplicate) {
        throw Object.assign(new Error("Este vídeo já foi enviado à caixa do TikTok nas últimas 24 horas. Evitei um envio duplicado."), { statusCode: 409 });
      }
      if (Number(usage.rows[0]?.recent || 0) >= 5) {
        throw Object.assign(new Error("Limite de segurança atingido: já existem cinco envios reservados ou enviados nas últimas 24 horas. Aguarde a liberação antes de enviar mais vídeos."), { statusCode: 429 });
      }
      throw Object.assign(new Error("Não foi possível reservar este envio. Tente novamente mais tarde."), { statusCode: 503 });
    }
    const reservationId = reservation.rows[0].id;

    let initializedAtTikTok = false;
    try {
      const chunkSize = file.size <= MAX_CHUNK ? file.size : MAX_CHUNK;
      if (file.size > MAX_CHUNK && chunkSize < MIN_CHUNK) throw new Error("Tamanho de bloco inválido.");
      const totalChunks = Math.ceil(file.size / chunkSize);
      const initialized = await apiJson(API, token, {
        source_info: { source: "FILE_UPLOAD", video_size: file.size, chunk_size: chunkSize, total_chunk_count: totalChunks }
      });
      const publishId = initialized.publish_id;
      const uploadUrl = initialized.upload_url;
      initializedAtTikTok = Boolean(publishId);
      if (!publishId || typeof publishId !== "string" || publishId.length > 64 ||
          !uploadUrl || typeof uploadUrl !== "string" || uploadUrl.length > 2048) {
        throw Object.assign(new Error("O TikTok retornou dados incompletos para o envio."), { statusCode: 502 });
      }
      // Persiste o identificador assim que o TikTok aceita a inicialização.
      // Se a transferência do arquivo falhar, ainda será possível consultar o status
      // e evitar uma reserva sem identificador que ocupe uma vaga indefinidamente.
      await database.query(
        "UPDATE tiktok_uploads SET publish_id=$2,updated_at=now() WHERE id=$1::uuid",
        [reservationId, publishId]
      );
      const parsedUpload = new URL(uploadUrl);
      if (parsedUpload.protocol !== "https:" || parsedUpload.hostname !== "open-upload.tiktokapis.com") {
        throw Object.assign(new Error("O TikTok retornou um endereço de envio inesperado."), { statusCode: 502 });
      }

      for (let index = 0; index < totalChunks; index++) {
        const start = index * chunkSize;
        const end = Math.min(file.size, start + chunkSize) - 1;
        const length = end - start + 1;
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers: {
            "content-type": mime,
            "content-length": String(length),
            "content-range": `bytes ${start}-${end}/${file.size}`
          },
          body: createReadStream(path, { start, end }),
          duplex: "half",
          redirect: "error",
          signal: AbortSignal.timeout(120000)
        });
        if (![201, 206].includes(response.status) || (index === totalChunks - 1 && response.status !== 201)) {
          const detail = (await response.text().catch(() => "")).slice(0, 300);
          const error = new Error("O TikTok não confirmou o envio do vídeo. HTTP " + response.status + (detail ? " — " + detail : ""));
          error.statusCode = response.status === 429 ? 429 : 502;
          throw error;
        }
      }
      await database.query(
        "UPDATE tiktok_uploads SET publish_id=$2,status='uploaded_to_inbox',updated_at=now() WHERE id=$1::uuid",
        [reservationId, publishId]
      );
      return {
        asset_id: asset.id,
        video_name: asset.original_name,
        publish_id: publishId,
        status: "uploaded_to_inbox",
        message: "Vídeo enviado à caixa de entrada do TikTok. Abra a notificação no TikTok para revisar e concluir a publicação."
      };
    } catch (error) {
      // Se o TikTok já criou o publish_id, mantemos a reserva por segurança:
      // uma falha de rede/DB não pode liberar uma tentativa potencialmente aceita.
      if (!initializedAtTikTok) {
        await database.query(
          "UPDATE tiktok_uploads SET status='failed',error_code=$2,updated_at=now() WHERE id=$1::uuid",
          [reservationId, String(error.statusCode || "upload_failed").slice(0, 80)]
        ).catch(() => {});
      }
      throw error;
    }
  }
  async function refreshUploadStatus(uploadId) {
    if (!oauth?.configured) throw Object.assign(new Error("Conecte uma conta TikTok antes de consultar os envios."), { statusCode: 409 });
    const found = await database.query(
      `SELECT id, open_id, publish_id, status FROM tiktok_uploads WHERE id=$1::uuid LIMIT 1`,
      [uploadId]
    );
    const upload = found.rows[0];
    if (!upload) throw Object.assign(new Error("Envio não encontrado."), { statusCode: 404 });
    if (!upload.publish_id) return { id: upload.id, status: upload.status, tiktok_status: "PROCESSING_UPLOAD" };
    const token = await oauth.getAccessToken(upload.open_id);
    const response = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ publish_id: upload.publish_id }),
      signal: AbortSignal.timeout(30000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (payload.error?.code && payload.error.code !== "ok")) {
      const error = new Error("Não foi possível consultar o status no TikTok. Código: " + String(payload.error?.code || response.status));
      error.statusCode = response.status === 429 ? 429 : response.status >= 500 ? 502 : 422;
      throw error;
    }
    const tiktokStatus = payload.data?.status;
    if (typeof tiktokStatus !== "string") throw Object.assign(new Error("O TikTok não retornou um status válido."), { statusCode: 502 });
    let status = upload.status;
    if (tiktokStatus === "PUBLISH_COMPLETE") status = "completed";
    else if (tiktokStatus === "FAILED") status = "failed";
    else if (["SEND_TO_USER_INBOX", "PROCESSING_UPLOAD"].includes(tiktokStatus)) status = "uploaded_to_inbox";
    await database.query(
      "UPDATE tiktok_uploads SET status=$2, tiktok_status=$3, updated_at=now() WHERE id=$1::uuid",
      [upload.id, status, tiktokStatus]
    );
    return { id: upload.id, publish_id: upload.publish_id, status, tiktok_status: tiktokStatus };
  }

  return { uploadDraft, refreshUploadStatus };
}
