import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { pages } from "../pages.mjs";

test("The landing page and playground share one release without loading the engine on arrival", async t => {
  const root = await mkdtemp(join(tmpdir(), "murmur-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const zip = join(root, "murmur-offline-v0.3.0.zip");
  await writeFile(zip, Buffer.alloc(1600000));
  await pages(zip, root);
  const home = await readFile(join(root, "index.html"), "utf8");
  const lab = await readFile(join(root, "playground/index.html"), "utf8");
  assert.doesNotMatch(home, /<script[^>]+src=|\{\{|\/\*FONTS\*\//);
  assert.equal(home.match(/@font-face {/g).length, 2);
  assert.ok(home.includes("Offline ZIP · 2 MB"));
  assert.ok(home.includes('href="./playground/"'));
  assert.ok(home.includes('href="./playground/#embed"'));
  assert.ok(home.includes("const sdkUrl = 'https://syalia.com/murmur/v0.3.0/murmur.js'"));
  assert.ok(lab.includes('<script src="https://syalia.com/murmur/v0.3.0/murmur.js">'));
  assert.ok(lab.includes('href="../help.html#life"'));
  assert.ok(lab.includes('href="../" class="syalia-brand"'));
  assert.ok(!lab.includes('href="./help.html'));
  for (const page of [home, lab]) {
    assert.ok(page.includes('href="https://github.com/syalia-srl/murmur/blob/v0.3.0/LICENSE">Apache-2.0</a>'));
    assert.doesNotMatch(page, /GPLv3|GNU GPL|The GPL|v0\.2\.0/);
  }
  const bookmark = home.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const hash of ["", "#how", "#try", "#embed"]) {
    const redirects = [];
    runInNewContext(bookmark, {
      location: { hash, search: "?x=1", replace: url => redirects.push(url) },
      window: { addEventListener() {} }
    });
    assert.deepEqual(redirects, ["#try", "#embed"].includes(hash) ? ["./playground/?x=1" + hash] : []);
  }
});
