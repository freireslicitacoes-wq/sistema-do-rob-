import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppServer } from "../src/server.js";

const jobId = "123e4567-e89b-42d3-a456-426614174000";

async function withServer(app, run) {
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${app.address().port}`);
  } finally {
    await new Promise((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
  }
}

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "tapai-clips-"));
  const clips = join(root, "clips");
  await mkdir(clips);
  const clip = join(clips, "clip-0.mp4");
  await writeFile(clip, Buffer.from("0123456789"));
  const database = { query: async () => ({ rows: [{ result_summary: { clips: [clip] } }] }) };
  try { await run({ root, clips, clip, app: createAppServer({ database, env: { CLIPS_STORAGE_DIR: clips } }) }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("clip preview serves only the requested file inside the clips storage root", async () => {
  await fixture(async ({ app, clip }) => withServer(app, async base => {
    const response = await fetch(`${base}/api/clip-jobs/${jobId}/clips/0`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "video/mp4");
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-length"), "10");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await (await import("node:fs/promises")).readFile(clip));
  }));
});

test("clip preview supports byte-range requests used by browser video players", async () => {
  await fixture(async ({ app }) => withServer(app, async base => {
    const response = await fetch(`${base}/api/clip-jobs/${jobId}/clips/0`, { headers: { range: "bytes=2-5" } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(response.headers.get("content-length"), "4");
    assert.equal(await response.text(), "2345");
  }));
});

test("clip preview rejects invalid and unsatisfiable byte ranges", async () => {
  await fixture(async ({ app }) => withServer(app, async base => {
    for (const range of ["bytes=20-30", "bytes=5-2", "bytes=0-1,4-5"]) {
      const response = await fetch(`${base}/api/clip-jobs/${jobId}/clips/0`, { headers: { range } });
      assert.equal(response.status, 416);
      assert.equal(response.headers.get("content-range"), "bytes */10");
    }
  }));
});

test("clip preview rejects a path that resolves outside the clips storage root", async (t) => {
  await fixture(async ({ root, clips }) => {
    const outside = join(root, "outside.mp4");
    await writeFile(outside, "private");
    const link = join(clips, "escape.mp4");

    try {
      await symlink(outside, link);
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
        t.skip("Windows nao permitiu criar symlink neste ambiente.");
        return;
      }
      throw error;
    }

    const database = { query: async () => ({ rows: [{ result_summary: { clips: [link] } }] }) };
    const app = createAppServer({ database, env: { CLIPS_STORAGE_DIR: clips } });
    await withServer(app, async base => {
      const response = await fetch(`${base}/api/clip-jobs/${jobId}/clips/0`);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error, "clip_not_found");
    });
  });
});
test("clip preview returns 404 for a missing clip index", async () => {
  await fixture(async ({ app }) => withServer(app, async base => {
    const response = await fetch(`${base}/api/clip-jobs/${jobId}/clips/1`);
    assert.equal(response.status, 404);
  }));
});
