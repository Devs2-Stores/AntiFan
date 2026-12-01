import * as esbuild from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const entry = path.join(pkgRoot, "src", "worker.ts");
const outFile = path.join(pkgRoot, "worker.mjs");
const checkOnly = process.argv.includes("--check");

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node20",
  legalComments: "none",
  logLevel: "silent",
  absWorkingDir: repoRoot,
});

const bundledText = result.outputFiles?.[0]?.text ?? "";
if (!bundledText) {
  throw new Error("esbuild produced empty output");
}

const normalizeEol = (text) => text.replace(/\r\n/g, "\n");

if (checkOnly) {
  const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
  if (normalizeEol(existing) !== normalizeEol(bundledText)) {
    console.error("worker.mjs is out of date with src/worker.ts");
    process.exit(1);
  }
  console.log("worker.mjs is up to date");
} else {
  fs.writeFileSync(outFile, bundledText, "utf8");
  console.log(`Built ${outFile} (${Buffer.byteLength(bundledText, "utf8")} bytes)`);
}
