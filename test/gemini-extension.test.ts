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

/**
 * The Cursor (Grok Build) plugin manifest, submitted at
 * cursor.com/marketplace/publish (curated, manually reviewed, open source
 * only). Same version and server as the Gemini manifest.
 */
const cursor = JSON.parse(readFileSync(".cursor-plugin/plugin.json", "utf8"));

test(".cursor-plugin/plugin.json carries the package version and the published server", () => {
  assert.equal(cursor.version, pkg.version, "bump .cursor-plugin/plugin.json's version with package.json");
  assert.match(cursor.name, /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/);
  assert.deepEqual(cursor.mcpServers.blockrun, ext.mcpServers.blockrun);
});

test(".cursor-plugin/plugin.json lists only skills that exist and are not retired", () => {
  for (const dir of cursor.skills) {
    assert.ok(existsSync(`${dir}/SKILL.md`), dir);
    assert.doesNotMatch(readFileSync(`${dir}/SKILL.md`, "utf8").slice(0, 400), /RETIRED/, dir);
  }
});
