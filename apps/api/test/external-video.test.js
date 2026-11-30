import test from "node:test";
import assert from "node:assert/strict";
import { resolveSafeExternalUrl, isPublicAddress } from "../src/external-video.js";
import { createAppServer } from "../src/server.js";

test("external video URLs require HTTPS and public DNS addresses", async () => {
  const lookupPublic = async () => [{ address: "93.184.216.34", family: 4 }];
  const safe = await resolveSafeExternalUrl("https://cdn.example/video.mp4", lookupPublic);
  assert.equal(safe.address, "93.184.216.34");
  await assert.rejects(() => resolveSafeExternalUrl("http://cdn.example/video.mp4", lookupPublic), /HTTPS/);
  await assert.rejects(() => resolveSafeExternalUrl("https://localhost/video.mp4", lookupPublic), /não é permitido/);
});

test("external video URL validation blocks private, loopback and mixed DNS answers", async () => {
  assert.equal(isPublicAddress("127.0.0.1"), false);
  assert.equal(isPublicAddress("10.0.0.8"), false);
  assert.equal(isPublicAddress("169.254.169.254"), false);
  assert.equal(isPublicAddress("::1"), false);
  await assert.rejects(() => resolveSafeExternalUrl("https://cdn.example/video.mp4", async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "192.168.1.20", family: 4 }
  ]), /privado ou não público/);
});

test("external URL intake requires explicit authorization before attempting download", async () => {
  const app = createAppServer({ database: { query: async () => ({ rows: [] }) } });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/media-assets/import-external-url`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://cdn.example/video.mp4" })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /autorização/);
  } finally {
    await new Promise((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
  }
});
