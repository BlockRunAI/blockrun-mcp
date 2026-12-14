import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

/**
 * The Gemini CLI extension gallery indexes this repo from its root manifest
 * (geminicli.com/docs/extensions/releasing: public repo, the
 * `gemini-cli-extension` topic, gemini-extension.json at the root). Its
 * version must be the package's, or a Gemini user sees an extension version
 * that no npm release has.
 */
const ext = JSON.parse(readFileSync("gemini-extension.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

test("gemini-extension.json carries the package version", () => {
  assert.equal(ext.version, pkg.version, "bump gemini-extension.json's version with package.json");
});

test("gemini-extension.json starts the published server and names a context file that exists", () => {
  assert.equal(ext.name, "blockrun");
  assert.deepEqual(ext.mcpServers.blockrun, { command: "npx", args: ["-y", `${pkg.name}@latest`] });
  assert.ok(existsSync(ext.contextFileName), ext.contextFileName);
  // Gemini reads the description raw: no brand-number markers in it.
  assert.doesNotMatch(ext.description, /<!--/);
});
