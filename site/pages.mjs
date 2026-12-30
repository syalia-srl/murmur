import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stage } from "./stage.mjs";

// Pages keeps the versioned SDK and guide at the site root.
export async function pages(zip, root) {
  const folder = join(root, "playground");
  const path = join(folder, "index.html");
  await mkdir(folder, { recursive: true });
  const { tag, size } = await stage(zip, path, "release");
  const playground = await readFile(path, "utf8");
  const fonts = playground.split("\n").filter(line =>
    line.startsWith("@font-face") && !line.includes("Material Icons"));
  const source = name => readFile(new URL(name, import.meta.url), "utf8");
  const notices = await Promise.all(["inter", "spacegrotesk"].map(name =>
    source(`../licenses/${name}-OFL.txt`)));
  const landing = (await source("./landing.html"))
    .replace("/*FONTS*/", () => fonts.join("\n") + "\n/*" + notices.join("\n") + "*/")
    .replaceAll("{{version}}", tag)
    .replace("{{size}}", String(Math.round(size / 1e6)));
  await writeFile(join(root, "index.html"), landing);
  await writeFile(path, playground
    .replaceAll('href="./help.html', 'href="../help.html')
    .replace('href="#home" class="syalia-brand"', 'href="../" class="syalia-brand"'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await pages(...process.argv.slice(2));
