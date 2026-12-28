import { fixture } from "../../sdk/tests/fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { stage } from "../stage.mjs";

const page = await readFile(new URL("../../index.html", import.meta.url), "utf8");
const guide = await readFile(new URL("../../help.html", import.meta.url), "utf8");
const generator = page.match(/<script id="examples">([\s\S]*?)<\/script>/)[1];
const viewer = page.match(/<script id="viewer">([\s\S]*?)<\/script>/)[1];
const context = { URL, document: { querySelectorAll: () => [] } };
runInNewContext(viewer, context);
runInNewContext(generator, context);
const { configuration, example, copyExample, wordErrorRate } = context;
const defaults = {
  lang: "auto", mode: "background", segment: "6", budget: "1800", every: "2560",
  beam: "1", batch: "40", terms: "", replace: "", host: "local",
  scriptPath: "", models: "", wasm: "", workers: ""
};
const cdn = "https://syalia.com/murmur/v0.1.0/murmur.js";
const local = "./murmur/murmur.js";
const literal = '</script><script>alert("á")</script>';

async function execute(html, source, options, path) {
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 2);
  assert.equal(scripts[0][1], ` src="${path.replaceAll("&", "&amp;")}"`);
  const elements = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(m => [m[1], {}]));
  const calls = [], handlers = {};
  const mic = {
    on(name, callback) { handlers[name] = callback; },
    async start(...args) { calls.push(["start", ...args]); },
    async stop() { calls.push(["stop"]); return 7; },
    async transcribe(file) { calls.push(["file", file]); },
    stream({ sampleRate }) {
      calls.push(["stream", sampleRate]);
      return {
        async push(block) { calls.push(["push", block]); },
        async finish() { calls.push(["finish"]); return 8; }
      };
    }
  };
  const host = {
    document: { currentScript: { textContent: "running script" }, getElementById: id => elements[id] },
    Murmur: { create(...args) {
      assert.deepEqual(structuredClone(args), options ? [options] : []);
      return mic;
    } }
  };
  runInNewContext(scripts[1][2], host);
  if (source === "mic") {
    await elements.start.onclick();
    assert.equal(elements.stop.disabled, false);
    await elements.stop.onclick();
    assert.deepEqual(calls, [["start"], ["stop"]]);
    mic.start = async () => { throw new Error("Permission denied"); };
    await elements.start.onclick();
    assert.equal(elements.status.textContent, "Permission denied");
    assert.equal(elements.start.disabled, false);
  } else if (source === "file") {
    elements.audio.files = ["note"];
    await elements.audio.onchange({ target: elements.audio });
    assert.deepEqual(calls, [["file", "note"]]);
    assert.equal(elements.audio.disabled, false);
  } else if (source === "media") {
    const stop = await host.listen("borrowed");
    assert.equal(await stop(), 7);
    assert.deepEqual(calls, [["start", "borrowed"], ["stop"]]);
  } else {
    const a = new Float32Array([0.1]), b = new Float32Array([0.2]);
    assert.equal(await host.read([a, b], 48000), 8);
    assert.deepEqual(calls, [["stream", 48000], ["push", a], ["push", b], ["finish"]]);
  }
  handlers.update({ text: "partial" });
  handlers.update({ text: "final", final: true, complete: false });
  assert.equal(elements.output.value, "final");
  assert.match(elements.status.textContent, /missing/);
}

for (const source of ["mic", "file", "media", "pcm"]) {
  for (const mode of ["instant", "background", "periodic", "polish"]) {
    for (const host of ["local", "cdn"]) {
      test(`${source} · ${mode} · ${host}`, async () => {
        const fields = { ...defaults, mode, host };
        const base = mode === "background" ? undefined : { recognition: { strategy: mode } };
        await execute(example(source, configuration(fields)), source, base, host === "local" ? local : cdn);

        const custom = {
          ...fields, lang: "es", segment: "3", every: "320", budget: "600", beam: "4", batch: "320",
          terms: `GitHub, GitHub, ${literal}`, replace: `Git Hub = ${literal}`,
          scriptPath: "../voice.js?a=1&b=2", models: "/models/", wasm: "./wasm/",
          workers: "https://assets.example.org/v1/workers/"
        };
        const recognition = { ...base?.recognition, batchMs: 320 };
        if (mode === "background") Object.assign(recognition, { segmentMs: 3000, maxFinishMs: 600 });
        if (mode === "periodic") recognition.intervalMs = 320;
        if (mode !== "instant") recognition.beamSize = 4;
        const expected = {
          languages: ["es"], recognition,
          vocabulary: { words: ["GitHub", literal], replacements: { "Git Hub": literal } }
        };
        const config = configuration(custom);
        assert.deepEqual(structuredClone(config.options), expected);
        fixture().create(config.exported).destroy();
        const { models, wasm, workers } = custom;
        await execute(example(source, config), source, { ...expected, assets: { models, wasm, workers } },
          custom.scriptPath);
      });
    }
  }
}

test("Invalid controls identify their field before export", () => {
  for (const [field, value] of Object.entries({
    lang: "fr", mode: "invalid", batch: "41", beam: "3", segment: "12", budget: "1901", host: "remote"
  })) assert.throws(() => configuration({ ...defaults, [field]: value }), { field });
  assert.throws(() => configuration({ ...defaults, mode: "periodic", every: "321" }), { field: "every" });
  for (const replace of ["missing", "a=b=c", "a=", "__proto__=x", "Git Hub=x\ngit  hub=y"]) {
    assert.throws(() => configuration({ ...defaults, replace }), { field: "replace" });
  }
  for (const field of ["models", "wasm", "workers"]) {
    assert.throws(() => configuration({ ...defaults, [field]: "/voice/" + field }), { field });
  }
  for (const field of ["scriptPath", "models", "wasm", "workers"]) {
    for (const url of ["https://", "https:/invalid", "http://[", "javascript:void(0)", "data:x",
      "file:///x", "//example.org/", " https://x", "bad path", 'x" onload="x', "x\\y", "x\ny"]) {
      assert.throws(() => configuration({ ...defaults, [field]: url }), { field }, url);
    }
    for (const url of ["https://example.org/a%20b/?a=1&b=2", "http://localhost:3000/", "/v/", "../v/", "v/"]) {
      const config = configuration({ ...defaults, [field]: url });
      assert.equal(field === "scriptPath" ? config.path : config.exported.assets[field], url);
    }
  }
});

test("Clipboard success and denial use the visible example", async () => {
  const node = { textContent: example("mic", configuration(defaults)) }, status = {};
  let copied, selected;
  context.navigator = { clipboard: { writeText: async value => copied = value } };
  context.getSelection = () => ({ selectAllChildren: value => selected = value });
  await copyExample(node, status);
  assert.equal(copied, node.textContent);
  assert.match(status.textContent, /contains/);
  context.navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
  await copyExample(node, status);
  assert.equal(selected, node);
  assert.match(status.textContent, /manual/);
});

test("Scoring requires reference words and permits insertion rates over 100%", () => {
  assert.equal(wordErrorRate("...", "abc"), null);
  assert.equal(wordErrorRate("¡SÍ, señor!", "sí señor"), 0);
  assert.equal(wordErrorRate("uno dos tres", "uno tres"), 1 / 3);
  assert.equal(wordErrorRate("one", "two three"), 2);
});

function checkPage(text, allowedScripts) {
  const sources = [];
  const markup = text.replace(/<script([^>]*)>([\s\S]*?)<\/script>/gi, (_, attributes, code) => {
    const src = attributes.match(/src="([^"]+)"/);
    if (src) sources.push(src[1]);
    else {
      assert.doesNotMatch(code, /new Worker\(/);
      new Function(code);
    }
    return "";
  });
  assert.deepEqual(sources, allowedScripts);
  assert.equal(markup.match(/url\((?!["']?(?:data:|%23|#))|@import|<link /)?.[0], undefined);
}

test("The private page and standalone guide need no external runtime or fonts", () => {
  checkPage(page, [local]);
  checkPage(guide, []);
  assert.throws(() => checkPage(page.replace(local, cdn), [local]), assert.AssertionError);
  assert.throws(() => checkPage(guide.replace("data:font/", "https://example.org/"), []), assert.AssertionError);
  assert.match(page, /href="\.\/murmur-offline-v0\.1\.0\.zip"/);
  for (const m of page.matchAll(/href="\.\/help\.html#(\w+)"/g)) assert.ok(guide.includes(`id=${m[1]}>`));
  assert.doesNotMatch(guide, /getUserMedia\(/);
});

test("Staging binds the CDN, ZIP and digest to one archive", async t => {
  const dir = await mkdtemp(join(tmpdir(), "murmur-site-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zip = join(dir, "murmur-offline-v0.1.0.zip"), out = join(dir, "index.html");
  await writeFile(zip, "");
  await assert.rejects(stage(zip, out, "private"), /empty/);
  await writeFile(zip, "abc");
  await stage(zip, out, "release");
  const release = await readFile(out, "utf8");
  assert.ok(release.includes(`<script src="${cdn}">`));
  assert.ok(release.includes('href="https://github.com/syalia-srl/murmur/releases/download/v0.1.0/murmur-offline-v0.1.0.zip"'));
  assert.ok(release.includes("v0.1.0 · 3 bytes · SHA-256 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
  const other = join(dir, "murmur-offline-v0.1.1.zip");
  await writeFile(other, "abc");
  await stage(other, out, "private");
  const html = await readFile(out, "utf8");
  assert.ok(html.includes('href="./murmur-offline-v0.1.1.zip"'));
  assert.ok(html.includes(`<script src="${local}">`));
  assert.ok(html.includes(cdn.replace("0.1.0", "0.1.1")));
});

// These narrow doubles exercise session transitions without loading media or a browser.
function playground(prepare = async () => {}) {
  const elements = {};
  for (const [, id] of page.matchAll(/ id=(\w+)/g)) {
    elements[id] = {
      id, style: {}, dataset: {}, value: defaults[id] || "", children: [], firstChild: {}, parentElement: {},
      classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, setSelectionRange() {},
      pause() {}, load() {}, append(child) { this.children.push(child); }
    };
  }
  elements.viewer = { textContent: viewer };
  elements.copy = {};
  elements.examples = { textContent: generator, previousElementSibling: { src: local } };
  elements.settings.elements = Object.keys(defaults).map(id => elements[id]);
  const sessions = [], tracks = [];
  const host = {
    URL, performance, queueMicrotask, setTimeout, clearTimeout,
    document: { currentScript: { textContent: "running script" }, getElementById: id => elements[id], createElement: () => ({}) },
    navigator: { mediaDevices: { async getUserMedia() {
      const track = { stop() { this.stopped = true; } };
      tracks.push(track);
      return { getTracks: () => [track] };
    } } },
    window: { addEventListener() {} },
    Murmur: { create(options) {
      const session = {
        options, prepare, events: {}, on(name, callback) {
          this.events[name] = callback;
          return () => { delete this.events[name]; };
        },
        async start(stream) { this.stream = stream; },
        async stop() { return this.emit("corrected", true); },
        async transcribe(file) { this.file = file; return this.emit("file", true); },
        cancel() { this.cancelled = true; },
        destroy() { this.destroyed = true; },
        emit(text, final = false) {
          const snapshot = {
            text, final, complete: final, confirmed: final ? text : "", refined: "", draft: final ? "" : text,
            processedSeconds: 2, coverage: 0.5, strategy: "instant", language: "en", liveMs: 200
          };
          this.events.update?.(snapshot);
          return snapshot;
        }
      };
      sessions.push(session);
      return session;
    } }
  };
  host.window.Murmur = host.Murmur;
  host.document.addEventListener = (name, handler) => {
    if (name === "input") elements.settings.oninput = () => handler({ target: { form: elements.settings } });
  };
  host.highlight = (pre, source) => { pre.textContent = source; };
  runInNewContext(generator, host);
  runInNewContext(page.match(/<script>\nconst \$ = id([\s\S]*?)<\/script>/)[0].slice(8, -9), host);
  return { elements, tracks, sessions, host };
}

test("The active session keeps its options and a manual edit survives Stop and late replies", async () => {
  const { elements: ui, tracks, sessions } = playground();
  ui.models.value = "https://example.org/models/";
  ui.settings.oninput();
  await new Promise(resolve => setImmediate(resolve));
  await ui.run.onclick();
  const [first] = sessions;
  assert.equal(first.stream.getTracks()[0], tracks[0]);
  assert.equal(ui.run.disabled, false);
  first.emit("first");
  assert.equal(ui.editor.value, "first");
  ui.editor.value = "manual\nedit";
  ui.editor.oninput();
  ui.mode.value = "polish";
  ui.settings.oninput();
  assert.deepEqual(structuredClone(first.options), {});
  first.emit("revised");
  await ui.run.onclick();
  assert.equal(ui.before.textContent, "revised");
  assert.equal(ui.after.textContent, "corrected");
  assert.match(ui.metrics.textContent, /instant.*50.0%.*Finish.*0.10/);
  assert.equal(ui.score.textContent, "");
  assert.equal(first.destroyed, true);
  assert.equal(tracks[0].stopped, true);
  assert.ok(ui.run.disabled);
  await new Promise(resolve => setTimeout(resolve, 320));
  await ui.run.onclick();
  const second = sessions[1];
  assert.equal(second.options.recognition.strategy, "polish");
  second.emit("next");
  first.emit("late");
  assert.equal(ui.editor.value, "manual\nedit");
  ui.resume.onclick();
  assert.equal(ui.editor.value, "next");
  ui.cancel.onclick();
  assert.ok(second.cancelled && second.destroyed && tracks[1].stopped);
  assert.equal(ui.editor.value, "");
});

test("Worker failure retains the visible result and releases the microphone", async () => {
  const { elements: ui, tracks, sessions } = playground();
  await new Promise(resolve => setImmediate(resolve));
  await ui.run.onclick();
  sessions[0].emit("partial");
  sessions[0].events.error({ code: "ASSET_LOAD_FAILED", message: "The asset is unavailable." });
  assert.match(ui.status.textContent, /ASSET_LOAD_FAILED/);
  assert.equal(ui.editor.value, "partial");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tracks[0].stopped, true);
  assert.equal(ui.run.disabled, false);
});

test("File input and timed replay release the retained blob on reset", async () => {
  const { elements: ui, tracks, sessions, host } = playground();
  await new Promise(resolve => setImmediate(resolve));
  const file = Object.assign(new Blob(["fixture"]), { name: "voice.wav" });
  ui.file.onchange({ target: { files: [file] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessions[0].file, file);
  assert.equal(ui.fileName.textContent, file.name);
  assert.equal(ui.replay.disabled, false);
  const url = ui.player.src;
  const calls = [];
  host.OfflineAudioContext = class {
    async decodeAudioData() {
      return { numberOfChannels: 2, length: 720, getChannelData: i => new Float32Array(720).fill(i) };
    }
  };
  host.setTimeout = setTimeout;
  Object.assign(sessions[0], {
    stream({ sampleRate }) {
      assert.equal(sampleRate, 16000);
      return {
        async push(block) { calls.push([block.length, block[0]]); },
        async finish() { return { complete: true }; }
      };
    }
  });
  await ui.replay.onclick();
  assert.deepEqual(calls, [[640, 0.5], [80, 0.5]]);
  assert.equal(tracks.length, 0);
  ui.clear.onclick();
  assert.equal(ui.replay.disabled, true);
  assert.equal(ui.fileName.textContent, "");
  await assert.rejects(fetch(url));
});

test("The demo drains a lost microphone before returning to idle", async () => {
  const { elements: ui, sessions } = playground();
  await new Promise(resolve => setImmediate(resolve));
  await ui.run.onclick();
  const [session] = sessions;
  session.stop = async () => {
    assert.equal(session.destroyed, undefined);
    const final = { ...session.emit("last words", true), complete: false };
    session.events.update(final);
    return final;
  };
  session.events.error({ code: "NO_INPUT" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.after.textContent, "last words");
  assert.match(ui.status.textContent, /last words may be missing/);
});

test("Input waits for verified readiness and uses the prepared recognizer", async () => {
  let finish;
  const { elements: ui, sessions, tracks } = playground(() => new Promise(resolve => { finish = resolve; }));
  for (const id of ["run", "file", "replay"]) assert.ok(ui[id].disabled);
  await ui.run.onclick();
  ui.file.onchange({ target: { files: [new Blob()] } });
  assert.equal(tracks.length, 0);
  assert.equal(sessions[0].file, undefined);
  sessions[0].events.progress({ loaded: 1500000, total: 3000000, cached: true });
  assert.match(ui.progress.textContent, /Cache.*1.50 \/ 3.00 MB/);
  assert.ok(ui.run.disabled);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.run.disabled, false);
  assert.equal(ui.file.disabled, false);
  assert.equal(ui.replay.disabled, true);
  await ui.run.onclick();
  await ui.run.onclick();
  await ui.run.onclick();
  assert.equal(sessions.length, 1);
  assert.equal(tracks.length, 2);
  assert.equal(ui.demoSource.textContent, "running script");
  assert.equal(ui.helpers.textContent, generator);
});

test("A failed integrity check blocks capture until a successful retry", async () => {
  let attempts = 0;
  const { elements: ui, tracks, sessions } = playground(async () => {
    if (!attempts++) throw Object.assign(new Error("Bad model."), { code: "INTEGRITY_FAILED" });
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ui.modelStatus.textContent, /INTEGRITY_FAILED/);
  assert.equal(ui.retry.hidden, false);
  assert.equal(sessions[0].destroyed, true);
  await ui.run.onclick();
  assert.equal(tracks.length, 0);
  ui.retry.onclick();
  assert.ok(ui.run.disabled);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.run.disabled, false);
  assert.equal(ui.retry.hidden, true);
  assert.equal(sessions.length, 2);
});

test("A stale preparation cannot enable input after a language change", async () => {
  let finish;
  const { elements: ui, sessions } = playground(() => new Promise(resolve => { finish = resolve; }));
  ui.lang.value = "es";
  ui.settings.oninput();
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sessions[0].destroyed);
  assert.ok(ui.run.disabled);
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.deepEqual(JSON.parse(ui.liveOptions.textContent), { languages: ["es"] });
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.run.disabled, false);
});

test("Both standalone viewers preserve hostile source as text and copy every byte", async () => {
  assert.equal(guide.match(/<script id="viewer">([\s\S]*?)<\/script>/)[1], viewer);
  const hostile = literal + '\r\n\t<img src=x onerror="alert(1)"> &amp; 😀';
  for (const [source, kind] of [
    [example("mic", configuration({ ...defaults, terms: hostile })), "tag"],
    [JSON.stringify({ text: hostile }, null, 2), "key"],
    [generator + "\n// " + hostile, "keyword"]
  ]) {
    const children = [];
    let copied;
    const host = {
      document: {
        querySelectorAll: () => [],
        createDocumentFragment: () => ({ append: child => children.push(child) }),
        createElement(tag) {
          assert.equal(tag, "span");
          return Object.seal({ className: "", textContent: "" });
        }
      },
      navigator: { clipboard: { writeText: value => { copied = value; } } }
    };
    runInNewContext(viewer, host);
    const pre = {
      replaceChildren() {
        this.textContent = children.map(child => typeof child === "string" ? child : child.textContent).join("");
      }
    };
    host.highlight(pre, source);
    assert(children.some(child => child.className === kind));
    assert.equal(pre.textContent, source);
    await host.copyExample(pre, {});
    assert.deepEqual(Buffer.from(copied), Buffer.from(source));
  }
});

test("The input meter follows the active session and returns to silence", async () => {
  const { elements: ui, sessions } = playground();
  await new Promise(resolve => setImmediate(resolve));
  await ui.run.onclick();
  sessions[0].events.level({ level: 0.001 });
  assert.equal(ui.level.value, 0.001);
  assert.equal(ui.fill.style.transform, "scaleX(0)");
  sessions[0].events.level({ level: 1 });
  assert.equal(ui.fill.style.transform, "scaleX(1)");
  await ui.run.onclick();
  assert.equal(ui.fill.style.transform, "scaleX(0)");
});
