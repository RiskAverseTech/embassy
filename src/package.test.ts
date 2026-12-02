/**
 * The installed `embassy` command. 2.0.0 pointed `bin` at the TypeScript
 * source, which plain node cannot run; these tests build the package the way
 * an install does and run the result with node alone.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));

test("bin and main point at compiled JavaScript, not at TypeScript source", () => {
  for (const target of [pkg.main, ...Object.values(pkg.bin as Record<string, string>)]) {
    assert.match(target, /\.js$/, `${target} must be JavaScript`);
    assert.doesNotMatch(target, /^src\//, `${target} must not point into src/`);
  }
  assert.equal(pkg.scripts.prepare, "npm run build", "an install from git builds the command");
});

test("the built command runs under plain node, with no TypeScript loader", (t) => {
  // Built inside the repository so the compiled files resolve the same
  // node_modules an installed copy would; removed again afterwards.
  const out = fs.mkdtempSync(path.join(root, ".build-test-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  const build = spawnSync(process.execPath, [tsc, "-p", path.join(root, "tsconfig.build.json"), "--outDir", out], { encoding: "utf-8" });
  assert.equal(build.status, 0, build.stdout + build.stderr);

  const cli = path.join(out, path.basename(pkg.bin.embassy));
  assert.equal(fs.existsSync(cli), true, "the build produced the file bin points at");
  assert.equal(fs.readFileSync(cli, "utf-8").startsWith("#!/usr/bin/env node"), true, "it keeps its shebang");

  // `charter` loads and validates the repository's own CHARTER.md: a real command, no network, no key.
  const run = spawnSync(process.execPath, [cli, "charter"], { encoding: "utf-8", env: { ...process.env, EMBASSY_HOME: root } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /platform|channel|route/i);
});
