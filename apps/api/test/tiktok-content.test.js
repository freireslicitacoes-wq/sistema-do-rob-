import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTikTokContent } from "../src/tiktok-content.js";

test("TikTok draft upload transfers a local asset to the inbox endpoint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tapai-tiktok-"));
  const filename = "asset.mp4";
  const bytes = Buffer.from("test-video-bytes");
  await writeFile(join(directory, filename), bytes);
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (options.method === "POST") {
      return new Response(JSON.stringify({ data: { publish_id: "publish-123", upload_url: "https://open-upload.tiktokapis.com/video/?token=test" }, error: { code: "ok" } }), { status: 200 });
    }
    return new Response(null, { status: 201 });
  };
  try {
    const database = { query: async (sql) => {
      if (sql.includes("FROM media_assets")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174000",
        original_name: "video.mp4",
        storage_reference: "local://" + filename,
        mime_type: "video/mp4",
        file_size_bytes: bytes.length
      }] };
      if (sql.includes("SELECT open_id FROM tiktok_accounts")) return { rows: [{ open_id: "account-123" }] };
      if (sql.includes("INSERT INTO tiktok_uploads")) return { rows: [{ id: "upload-123" }] };
      return { rows: [] };
    } };
    const oauth = { configured: true, getAccessToken: async () => "test-token" };
    const service = createTikTokContent({ database, oauth, directory });
    const result = await service.uploadDraft("123e4567-e89b-42d3-a456-426614174000");
    assert.equal(result.publish_id, "publish-123");
    assert.equal(result.status, "uploaded_to_inbox");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[1].options.method, "PUT");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("TikTok draft upload refuses assets outside local storage", async () => {
  const database = { query: async () => ({ rows: [{
    id: "123e4567-e89b-42d3-a456-426614174000",
    original_name: "video.mp4",
    storage_reference: "https://example.com/video.mp4",
    mime_type: "video/mp4",
    file_size_bytes: 10
  }] }) };
  const service = createTikTokContent({ database, oauth: { configured: true, getAccessToken: async () => "token" }, directory: tmpdir() });
  await assert.rejects(service.uploadDraft("123e4567-e89b-42d3-a456-426614174000"), /não está armazenado localmente/);
});

test("TikTok draft upload rejects AVI because TikTok accepts MP4, MOV, and WebM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tapai-tiktok-"));
  const filename = "asset.avi";
  const bytes = Buffer.from("test-video-bytes");
  await writeFile(join(directory, filename), bytes);
  const database = { query: async () => ({ rows: [{
    id: "123e4567-e89b-42d3-a456-426614174000",
    original_name: "video.avi",
    storage_reference: "local://" + filename,
    mime_type: "video/x-msvideo",
    file_size_bytes: bytes.length
  }] }) };
  const service = createTikTokContent({
    database,
    oauth: { configured: true, getAccessToken: async () => "token" },
    directory
  });
  try {
    await assert.rejects(service.uploadDraft("123e4567-e89b-42d3-a456-426614174000"), /Formato não aceito pelo TikTok/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("TikTok inbox upload blocks a sixth reservation within 24 hours", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tapai-tiktok-"));
  const filename = "asset.mp4";
  const bytes = Buffer.from("test-video-bytes");
  await writeFile(join(directory, filename), bytes);
  const database = { query: async (sql) => {
    if (sql.includes("FROM media_assets")) return { rows: [{
      id: "123e4567-e89b-42d3-a456-426614174000",
      original_name: "video.mp4",
      storage_reference: "local://" + filename,
      mime_type: "video/mp4",
      file_size_bytes: bytes.length
    }] };
    if (sql.includes("SELECT open_id FROM tiktok_accounts")) return { rows: [{ open_id: "account-123" }] };
    if (sql.includes("INSERT INTO tiktok_uploads")) return { rows: [] };
    if (sql.includes("count(*) FILTER")) return { rows: [{ recent: 5, duplicate: false }] };
    return { rows: [] };
  } };
  const service = createTikTokContent({
    database,
    oauth: { configured: true, getAccessToken: async () => "token" },
    directory
  });
  try {
    await assert.rejects(service.uploadDraft("123e4567-e89b-42d3-a456-426614174000"), /cinco envios/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("TikTok inbox upload blocks duplicate asset within 24 hours", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tapai-tiktok-"));
  const filename = "asset.mp4";
  const bytes = Buffer.from("test-video-bytes");
  await writeFile(join(directory, filename), bytes);
  const database = { query: async (sql) => {
    if (sql.includes("FROM media_assets")) return { rows: [{
      id: "123e4567-e89b-42d3-a456-426614174000",
      original_name: "video.mp4",
      storage_reference: "local://" + filename,
      mime_type: "video/mp4",
      file_size_bytes: bytes.length
    }] };
    if (sql.includes("SELECT open_id FROM tiktok_accounts")) return { rows: [{ open_id: "account-123" }] };
    if (sql.includes("INSERT INTO tiktok_uploads")) return { rows: [] };
    if (sql.includes("count(*) FILTER")) return { rows: [{ recent: 1, duplicate: true }] };
    return { rows: [] };
  } };
  const service = createTikTokContent({
    database,
    oauth: { configured: true, getAccessToken: async () => "token" },
    directory
  });
  try {
    await assert.rejects(service.uploadDraft("123e4567-e89b-42d3-a456-426614174000"), /envio duplicado/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
