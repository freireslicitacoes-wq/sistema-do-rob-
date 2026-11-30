import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

test("web dashboard has valid JavaScript and all new external-link controls", async () => {
  const root = dirname(fileURLToPath(import.meta.url));
  const html = await readFile(join(root, "../../web/index.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(script, "dashboard script should exist");
  assert.doesNotThrow(() => new Function(script), "dashboard JavaScript should parse");
  for (const id of ["externalForm", "externalUrl", "externalAuthorized", "externalButton", "clipJobsPanel", "clipJobsList", "refreshClipJobs"]) {
    assert.match(html, new RegExp(`id=["']${id}["']`), `missing dashboard element: ${id}`);
  }
  assert.match(html, /id=["']uploadForm["']/);
  assert.match(script, /\$\("uploadForm"\)\.addEventListener\("submit"/);
  assert.match(script, /request\.upload\.addEventListener\("progress"/);
  assert.match(script, /Este vídeo já está cadastrado na biblioteca/);
  assert.match(script, /\/api\/media-assets\/import-external-url/);
  assert.match(script, /\/api\/clip-jobs/);
  assert.match(script, /running:"Processando",review_pending:"Aguardando revisão"/);
  assert.match(script, /Ver cortes e detalhes/);
  assert.match(script, /\/api\/clip-jobs\//);
  assert.match(script, /video\.controls=true/);
  assert.match(script, /Prévia dos cortes — revisão humana necessária/);
});
