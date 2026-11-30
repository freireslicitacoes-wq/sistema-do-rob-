import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import https from "node:https";
import { createWriteStream } from "node:fs";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { basename, extname } from "node:path";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"]);

function ipv4IsPublic(address) {
  const n = address.split(".").map(Number);
  if (n.length !== 4 || n.some(v => !Number.isInteger(v) || v < 0 || v > 255)) return false;
  const [a,b,c] = n;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99) || (b === 0 && c === 0))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

function ipv6IsPublic(address) {
  const value = address.toLowerCase().split("%")[0];
  // Permit only global-unicast 2000::/3; this excludes loopback, link-local,
  // unique-local, IPv4-mapped and unspecified addresses.
  if (!/^[23]/.test(value)) return false;
  if (value.startsWith("2001:db8:")) return false;
  return true;
}

export function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4 ? ipv4IsPublic(address) : family === 6 ? ipv6IsPublic(address) : false;
}

export async function resolveSafeExternalUrl(input, lookupImpl = lookup) {
  let url;
  try { url = new URL(input); } catch { throw Object.assign(new Error("Informe um link válido."), { statusCode: 400 }); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw Object.assign(new Error("Por segurança, só aceitamos links HTTPS públicos na porta padrão."), { statusCode: 400 });
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || isIP(host) && !isPublicAddress(host)) {
    throw Object.assign(new Error("Este endereço não é permitido por segurança."), { statusCode: 400 });
  }
  let records;
  try { records = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookupImpl(host, { all: true, verbatim: true }); }
  catch { throw Object.assign(new Error("Não foi possível validar o endereço do link."), { statusCode: 400 }); }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw Object.assign(new Error("O link aponta para um endereço privado ou não público e foi bloqueado."), { statusCode: 400 });
  }
  return { url, address: records[0].address, family: records[0].family };
}

function requestPinned(url, address, family) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: "GET",
      headers: { "user-agent": "TikTokAutoPublisher/0.2", accept: "video/*,application/octet-stream;q=0.8" },
      lookup: (_hostname, _options, callback) => callback(null, address, family),
      timeout: 30000
    }, resolve);
    req.on("timeout", () => req.destroy(new Error("Tempo limite excedido ao baixar o vídeo.")));
    req.on("error", reject);
    req.end();
  });
}

function filenameFromResponse(url, response) {
  const disposition = response.headers["content-disposition"] || "";
  const utf8 = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  let name = utf8 ? decodeURIComponent(utf8[1]) : plain ? plain[1] : basename(url.pathname);
  name = String(name || "video.mp4").replace(/[\\/\x00-\x1f]/g, "_").slice(-180);
  if (!extname(name)) name += ".mp4";
  return name;
}

export async function downloadExternalVideo(input, tempPath, maxBytes, lookupImpl = lookup) {
  let current = input;
  let response;
  for (let hop = 0; hop <= 4; hop++) {
    const safe = await resolveSafeExternalUrl(current, lookupImpl);
    response = await requestPinned(safe.url, safe.address, safe.family);
    if (REDIRECTS.has(response.statusCode)) {
      const location = response.headers.location;
      response.resume();
      if (!location || hop === 4) throw Object.assign(new Error("O link redirecionou muitas vezes ou retornou um redirecionamento inválido."), { statusCode: 422 });
      current = new URL(location, safe.url).toString();
      continue;
    }
    break;
  }
  if (!response || response.statusCode !== 200) {
    response?.resume();
    throw Object.assign(new Error("Não foi possível baixar o vídeo. O endereço pode exigir login ou não permitir acesso direto."), { statusCode: 422 });
  }
  const name = filenameFromResponse(new URL(current), response);
  if (!VIDEO_EXTENSIONS.has(extname(name).toLowerCase())) {
    response.resume();
    throw Object.assign(new Error("O link não parece apontar para um arquivo de vídeo compatível."), { statusCode: 415 });
  }
  const type = String(response.headers["content-type"] || "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/json")) {
    response.resume();
    throw Object.assign(new Error("O endereço retornou uma página web, não um arquivo de vídeo. Use um link direto e público para o arquivo."), { statusCode: 415 });
  }
  const declared = Number(response.headers["content-length"] || 0);
  if (declared > maxBytes) {
    response.resume();
    throw Object.assign(new Error("O vídeo excede o limite de tamanho configurado."), { statusCode: 413 });
  }
  let received = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      callback(received > maxBytes ? Object.assign(new Error("O vídeo excede o limite de tamanho configurado."), { statusCode: 413 }) : null, chunk);
    }
  });
  await pipeline(Readable.from(response), limiter, createWriteStream(tempPath, { flags: "wx" }));
  return { name, sourceUrl: input, contentType: type || null };
}
