// Writes skills/gotest-axi/SKILL.md from src/skill.ts.
//   npm run build:skill    write the file
//   npm run skill:check    fail if the committed file is stale
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createSkillMarkdown } from "../src/skill.js";

const target = new URL("../skills/gotest-axi/SKILL.md", import.meta.url);
const expected = createSkillMarkdown();

if (process.argv.includes("--check")) {
  const actual = await readFile(target, "utf8").catch(() => null);
  if (actual !== expected) {
    console.error("skills/gotest-axi/SKILL.md is out of date. Run `npm run build:skill` and commit it.");
    process.exit(1);
  }
  console.log("skills/gotest-axi/SKILL.md is up to date.");
} else {
  await mkdir(new URL("../skills/gotest-axi/", import.meta.url), { recursive: true });
  await writeFile(target, expected);
  console.log(`Wrote ${fileURLToPath(target)}`);
}
