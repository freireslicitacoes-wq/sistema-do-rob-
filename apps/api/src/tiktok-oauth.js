import {
  createHash, randomBytes, createCipheriv, createDecipheriv
} from "node:crypto";

const TIKTOK_AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize/";
const TIKTOK_TOKEN_URL = "https://open.tiktokapis.com/v2/oauth/token/";
const REDIRECT_DEFAULT = "http://localhost:3000/api/tiktok/oauth/callback";

function base64url(buffer) {
  return buffer.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function encryptTokens(tokens, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}
function decryptTokens(row, key) {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.token_iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.token_auth_tag, "base64"));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(row.encrypted_tokens, "base64")), decipher.final()
  ]).toString("utf8"));
}
function htmlPage(title, message) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px system-ui;max-width:650px;margin:12vh auto;padding:24px;color:#172033"><h1>${title}</h1><p>${message}</p><p>Você pode fechar esta janela e voltar ao Auto Publisher AI.</p></body></html>`;
}
function html(response, status, title, message) {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(htmlPage(title, message));
}

export function createTikTokOAuth({ database, env = process.env }) {
  const clientKey = env.TIKTOK_CLIENT_KEY || "";
  const clientSecret = env.TIKTOK_CLIENT_SECRET || "";
  const redirectUri = env.TIKTOK_REDIRECT_URI || REDIRECT_DEFAULT;
  const keyText = env.TIKTOK_TOKEN_ENCRYPTION_KEY || "";
  let encryptionKey = null;
  if (keyText) {
    const decoded = Buffer.from(keyText, "base64");
    if (decoded.length === 32) encryptionKey = decoded;
  }
  const configured = Boolean(database && clientKey && clientSecret && encryptionKey &&
    redirectUri.startsWith("http://localhost:") && !/[?#]/.test(redirectUri));
  const requestedScopes = (env.TIKTOK_SCOPES || "user.info.basic,video.upload").split(",").map(x => x.trim()).filter(Boolean).join(",");
  const readyMessage = "Integração TikTok não configurada. Configure as variáveis TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET e TIKTOK_TOKEN_ENCRYPTION_KEY no ambiente local da API.";

  async function start(response) {
    if (!configured) { html(response, 503, "TikTok não configurado", readyMessage); return; }
    const state = base64url(randomBytes(32));
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const stateHash = createHash("sha256").update(state).digest("hex");
    await database.query(
      "DELETE FROM tiktok_oauth_states WHERE expires_at < now()"
    );
    await database.query(
      `INSERT INTO tiktok_oauth_states(state_hash,code_verifier,requested_scopes,expires_at)
       VALUES ($1,$2,$3,now()+interval '10 minutes')`,
      [stateHash, verifier, requestedScopes]
    );
    const auth = new URL(TIKTOK_AUTHORIZE_URL);
    auth.search = new URLSearchParams({
      client_key: clientKey, scope: requestedScopes, response_type: "code",
      redirect_uri: redirectUri, state, code_challenge: challenge,
      code_challenge_method: "S256"
    }).toString();
    response.writeHead(302, { location: auth.toString(), "cache-control": "no-store" });
    response.end();
  }

  async function callback(requestUrl, response) {
    if (!configured) { html(response, 503, "TikTok não configurado", readyMessage); return; }
    const params = new URL(requestUrl, "http://localhost").searchParams;
    const providerError = params.get("error_description") || params.get("error");
    if (providerError) { html(response, 400, "Conexão não concluída", "O TikTok não autorizou a conexão. Volte ao aplicativo e tente novamente."); return; }
    const code = params.get("code");
    const state = params.get("state");
    if (!code || !state || code.length > 4096 || state.length > 256) {
      html(response, 400, "Resposta inválida", "O retorno do TikTok está incompleto. Inicie a conexão novamente."); return;
    }
    const stateHash = createHash("sha256").update(state).digest("hex");
    const consumed = await database.query(
      `DELETE FROM tiktok_oauth_states WHERE state_hash=$1 AND expires_at > now()
       RETURNING code_verifier, requested_scopes`, [stateHash]
    );
    if (!consumed.rows.length) { html(response, 400, "Sessão expirada", "A solicitação expirou ou não corresponde à conexão iniciada. Inicie novamente."); return; }
    const form = new URLSearchParams({
      client_key: clientKey, client_secret: clientSecret, code,
      grant_type: "authorization_code", redirect_uri: redirectUri,
      code_verifier: consumed.rows[0].code_verifier
    });
    const tokenResponse = await fetch(TIKTOK_TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cache-control": "no-cache" },
      body: form, signal: AbortSignal.timeout(20000)
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || tokenData.error || !tokenData.access_token || !tokenData.refresh_token || !tokenData.open_id) {
      console.error("TikTok token exchange failed", { status: tokenResponse.status, error: tokenData.error || "invalid_token_response", log_id: tokenData.log_id });
      html(response, 502, "Não foi possível conectar", "O TikTok não concluiu a autorização. Verifique os produtos e escopos liberados no portal e tente novamente."); return;
    }
    const sealed = encryptTokens({ access_token: tokenData.access_token, refresh_token: tokenData.refresh_token }, encryptionKey);
    await database.query(
      `INSERT INTO tiktok_accounts(open_id,encrypted_tokens,token_iv,token_auth_tag,scopes,access_expires_at,refresh_expires_at)
       VALUES($1,$2,$3,$4,$5,now()+make_interval(secs=>$6),now()+make_interval(secs=>$7))
       ON CONFLICT(open_id) DO UPDATE SET encrypted_tokens=EXCLUDED.encrypted_tokens,
       token_iv=EXCLUDED.token_iv,token_auth_tag=EXCLUDED.token_auth_tag,scopes=EXCLUDED.scopes,
       access_expires_at=EXCLUDED.access_expires_at,refresh_expires_at=EXCLUDED.refresh_expires_at,updated_at=now()`,
      [tokenData.open_id, sealed.ciphertext, sealed.iv, sealed.tag, tokenData.scope || consumed.rows[0].requested_scopes,
       Number(tokenData.expires_in || 7200), Number(tokenData.refresh_expires_in || 15552000)]
    );
    html(response, 200, "TikTok conectado", "Sua conta TikTok foi conectada e os tokens foram armazenados criptografados no servidor local.");
  }

  async function status() {
    if (!configured) return { configured: false, connected: false, message: readyMessage };
    const result = await database.query(
      "SELECT open_id,scopes,access_expires_at,refresh_expires_at,connected_at FROM tiktok_accounts ORDER BY connected_at DESC LIMIT 1"
    );
    return { configured: true, connected: Boolean(result.rows.length), account: result.rows[0] || null };
  }

  async function getAccessToken(openId = null) {
    if (!configured) throw new Error(readyMessage);
    const result = await database.query(
      `SELECT * FROM tiktok_accounts WHERE ($1::text IS NULL OR open_id=$1)
       ORDER BY connected_at DESC LIMIT 1`, [openId]
    );
    const row = result.rows[0];
    if (!row) throw new Error("Nenhuma conta TikTok conectada.");
    let tokens = decryptTokens(row, encryptionKey);
    if (new Date(row.access_expires_at).getTime() > Date.now() + 60000) return tokens.access_token;
    if (new Date(row.refresh_expires_at).getTime() <= Date.now()) throw new Error("A autorização TikTok expirou. Conecte a conta novamente.");
    const form = new URLSearchParams({
      client_key: clientKey, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: tokens.refresh_token
    });
    const refreshed = await fetch(TIKTOK_TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form, signal: AbortSignal.timeout(20000)
    });
    const data = await refreshed.json().catch(() => ({}));
    if (!refreshed.ok || data.error || !data.access_token || !data.refresh_token) {
      console.error("TikTok token refresh failed", { status: refreshed.status, error: data.error || "invalid_refresh_response", log_id: data.log_id });
      throw new Error("Não foi possível renovar a autorização TikTok. Reconecte a conta.");
    }
    tokens = { access_token: data.access_token, refresh_token: data.refresh_token };
    const sealed = encryptTokens(tokens, encryptionKey);
    await database.query(
      `UPDATE tiktok_accounts SET encrypted_tokens=$2,token_iv=$3,token_auth_tag=$4,
       access_expires_at=now()+make_interval(secs=>$5),refresh_expires_at=now()+make_interval(secs=>$6),updated_at=now()
       WHERE open_id=$1`,
      [row.open_id,sealed.ciphertext,sealed.iv,sealed.tag,Number(data.expires_in || 7200),Number(data.refresh_expires_in || 15552000)]
    );
    return tokens.access_token;
  }

  return { configured, start, callback, status, getAccessToken };
}
