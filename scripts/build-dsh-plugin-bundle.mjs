import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Resolve the esbuild installed with tsx even when pnpm isolates transitive dependencies.
const { build } = createRequire(import.meta.resolve("tsx"))("esbuild");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const dir = "dist/dsh-plugin-bundle";
const entry = "hargent-control-plane.mjs";
const outfile = path.join(dir, entry);

await build({
  stdin: {
    contents: 'export { name, apply } from "./packages/dsh-plugin/src/index.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile,
});

const sha256 = createHash("sha256").update(readFileSync(outfile)).digest("hex");
writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version, entry, sha256 }, null, 2) + "\n");
