import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export async function stage(zip, destination, delivery) {
  const match = /^murmur-offline-(v\d+\.\d+\.\d+(?:-experimental)?)\.zip$/.exec(basename(zip));
  if (!match || !["private", "release"].includes(delivery))
    throw new Error("The page requires a versioned offline ZIP and private or release delivery.");
  const tag = match[1];
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(zip)) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size) throw new Error("The offline archive is empty.");
  const page = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const cdn = `https://syalia.com/murmur/${tag}/murmur.js`;
  const published = delivery === "release";
  const download = published
    ? `https://github.com/syalia-srl/murmur/releases/download/${tag}/${basename(zip)}`
    : `./${basename(zip)}`;
  const note = published ? "" : " · Private build. The CDN example targets the planned release.";
  let html = page
    .replace(/const cdnScript = ".*?";/, `const cdnScript = "${cdn}";`)
    .replace('href="./murmur-offline-v0.3.0.zip"', `href="${download}"`)
    .replace(/<small id=bundleInfo>.*?<\/small>/,
      `<small id=bundleInfo>${tag} · ${size} bytes · SHA-256 ${hash.digest("hex")}${note}</small>`);
  if (published) {
    html = html.replace('<script src="./murmur/murmur.js">', `<script src="${cdn}">`)
      .replace('<option value=cdn>CDN</option><option selected value=local>',
        '<option selected value=cdn>CDN</option><option value=local>');
  }
  await writeFile(destination, html);
  return { tag, size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await stage(...process.argv.slice(2));
