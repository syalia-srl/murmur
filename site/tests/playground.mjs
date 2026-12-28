// The release page and every request for its pinned runtime use local files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { stage } from "../stage.mjs";

const root = "https://syalia.com/murmur/";
const output = "dist/playground";
await mkdir(output, { recursive: true });
await stage("dist/murmur-offline-v0.2.0.zip", output + "/index.html", "release");
const wav = resolve(output, "example.wav");
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i",
  "flite=text='The meeting starts at nine in the morning.':voice=slt", "-ar", "16000", wav]);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    "--use-file-for-fake-audio-capture=" + wav]
});
try {
  const page = await browser.newPage({ reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(60000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const req = route.request();
    const path = req.url().slice(root.length);
    if (req.method() === "GET" && req.url().startsWith(root)) {
      if (!path) return route.fulfill({ path: output + "/index.html" });
      if (path === "help.html") return route.fulfill({ path });
      if (/^v0\.2\.0\/[\w./-]+$/.test(path)) return route.fulfill({ path: "dist/" + path });
    }
    errors.push(req.method() + " " + req.url());
    return route.abort();
  });
  const shot = name => page.screenshot({ path: output + "/" + name + ".png" });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const model = "**/models/en-es-it-pt.tzf.gz";
  await page.route(model, async route => {
    await gate;
    await route.fulfill({ body: "invalid" });
  }, { times: 1 });
  const pending = page.waitForRequest(model);
  await page.goto(root);
  await pending;
  for (const id of ["run", "file", "replay"]) assert(await page.isDisabled("#" + id));
  assert(await page.isVisible("#loadBar"));
  release();
  await page.waitForSelector("#retry:visible");
  assert.match(await page.innerText("#modelStatus"), /INTEGRITY_FAILED/);
  assert(await page.isDisabled("#run"));
  await page.click("#retry");
  await page.waitForSelector("#run:enabled");
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await shot("ready-" + width);
    const layout = await page.evaluate(() => {
      const top = id => document.getElementById(id).getBoundingClientRect().top;
      return { width: document.documentElement.scrollWidth, height: document.body.scrollHeight,
        mic: top("run"), language: top("lang"), transcript: top("sample"), advanced: top("advanced") };
    });
    console.log(layout);
    assert.equal(layout.width, width);
    assert(layout.mic < height * 0.55 && layout.language < height / 2 && layout.transcript + 100 < height);
    assert.equal(await page.locator(".fold[open]").count(), 0);
    assert.deepEqual(await page.locator("a:visible,button:visible,select:visible,summary:visible,.picker")
      .evaluateAll(nodes => nodes.filter(node => node.offsetHeight < 44 ||
        node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.textContent)), []);
    assert(await page.evaluate(() => {
      const style = id => getComputedStyle(document.getElementById(id));
      return style("file").opacity === "0" && style("lang").appearance === "none" &&
        style("fill").transform !== "none" && style("snippet").whiteSpace === "pre-wrap";
    }));
  }
  await page.click("#run");
  await page.waitForFunction(() => document.getElementById("level").value > 0.005 &&
    document.getElementById("fill").getBoundingClientRect().width > 0);
  await shot("capture");
  await page.click("#run");
  await page.waitForSelector("#replay:enabled");
  assert.equal(await page.textContent("#fileName"), "Microphone recording");
  assert.equal(await page.locator("#level").evaluate(node => node.value), 0);
  await page.setInputFiles("#file", wav);
  await page.waitForSelector("#replay:enabled");
  assert.equal(await page.textContent("#fileName"), "example.wav");
  assert(await page.isVisible("#player"));
  assert.match(await page.inputValue("#editor"), /starts.*morning/i);
  assert.equal(await page.inputValue("#mode"), "batch");
  assert.match(await page.textContent("#metrics"), /batch.*100.0% processed/);
  await shot("file");
  await page.click("#replay");
  await page.waitForSelector("#replay:enabled");
  assert.match(await page.inputValue("#editor"), /starts.*morning/i);
  await page.click("#diagnostics summary");
  await page.click("#eventPanel summary");
  await page.waitForSelector("#event .key");
  assert(JSON.parse(await page.textContent("#event")).final);
  await page.click("#clear");
  assert.equal(await page.textContent("#fileName"), "");
  await page.click("#advanced summary");
  await page.focus("#budget");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.textContent("#finN"), "2.5 s");
  assert(await page.isDisabled("#run"));
  await page.locator("#advanced").scrollIntoViewIfNeeded();
  assert(await page.evaluate(() => {
    const style = getComputedStyle(document.getElementById("budget"));
    return style.appearance === "none" && style.outlineStyle === "solid";
  }));
  await shot("advanced");
  assert.equal(await page.getAttribute("#sources [data-type=pcm]", "aria-pressed"), "true");
  await page.click("#reset");
  assert.equal(await page.getAttribute("#sources [data-type=mic]", "aria-pressed"), "true");
  assert.equal(await page.inputValue("#budget"), "3000");
  await page.selectOption("#lang", "es");
  await page.waitForSelector("#run:enabled");
  assert.deepEqual(JSON.parse(await page.textContent("#liveOptions")), { languages: ["es"] });
  await page.click("#demoCode > summary");
  assert(await page.evaluate(() => {
    const text = id => document.getElementById(id).textContent;
    return text("demoSource") === document.scripts[document.scripts.length - 1].textContent &&
      text("helpers") === text("examples") && text("viewerSource") === text("viewer") &&
      document.getElementById("sdkUrl").href === document.querySelector("script[src]").src;
  }));
  await page.locator("#demoCode .codebox").nth(1).getByText("Expand", { exact: true }).click();
  await page.waitForSelector("dialog[open] #demoSource .keyword");
  await shot("javascript");
  await page.locator("dialog[open] button").first().click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.textContent("#demoSource"));
  await page.keyboard.press("Escape");
  await page.waitForSelector("#demoCode > .codebox #demoSource");
  await page.evaluate(() => document.getElementById("embed").scrollIntoView());
  await shot("integration");
  await page.locator("#embed details summary").last().click();
  assert.match(await page.innerText("#bundleInfo"), /SHA-256 [a-f0-9]{64}/);
  const hostile = '</script><img src=x onerror="window.injected=true"> & á 😀';
  await page.fill("#terms", hostile);
  await page.click("#embed details:first-of-type summary");
  await page.fill("#scriptPath", "./custom.js");
  const source = await page.evaluate(() => example("mic", next));
  assert(source.includes("./custom.js"));
  assert.equal(await page.textContent("#snippet"), source);
  assert.equal(await page.locator("pre img, pre script").count(), 0);
  assert.equal(await page.evaluate(() => window.injected), undefined);
  const options = JSON.parse(await page.textContent("#liveOptions"));
  assert.deepEqual(options.vocabulary.words, [hostile]);
  assert(!options.assets);
  assert(await page.evaluate(() => document.getElementById("sdkUrl").href.endsWith("/v0.2.0/murmur.js")));
  await page.click("#copy");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.click("#copy");
  assert.equal(await page.evaluate(() => getSelection().toString()), source);
  await page.goto(root + "help.html#quick");
  await page.waitForSelector("pre .tag");
  assert(await page.evaluate(() => !window.Murmur && document.documentElement.scrollWidth <= innerWidth));
  await shot("guide");
  assert.deepEqual(errors, []);
  console.log("The release playground passed with", errors.length, "unexpected requests or errors.");
} finally {
  await browser.close();
}
