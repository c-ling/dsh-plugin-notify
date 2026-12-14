// Manifest assertions for the DSH 0.3 compatibility bump. `engines.dsh` is the
// only compatibility gate the running DSH 0.3.0-rc.1 applies to this package.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const readmeZh = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const readmeEn = readFileSync(new URL("../README-en.md", import.meta.url), "utf8");

test("package declares DSH 0.3 support and a major version bump", () => {
  assert.equal(packageJson.version, "2.0.0", "dropping 0.2.x support is a major change");
  assert.equal(packageJson.engines?.dsh, "^0.3.0-rc.1");
  assert.equal(packageJson.dsh?.bundle?.patch, "./cordis.patch.yml");
  assert.equal(packageJson.dsh?.client?.platform, "web");
  assert.equal(packageJson.dsh?.client?.immediately, true);
});

test("both READMEs state the 0.3 compatibility target and current version", () => {
  assert.match(readmeZh, /DeepSeek Harness 0\.3\.0\+/);
  assert.match(readmeEn, /DeepSeek Harness 0\.3\.0\+/);
  assert.match(readmeZh, /v2\.0\.0/);
  assert.match(readmeEn, /v2\.0\.0/);
  assert.doesNotMatch(readmeZh, /#v1\.4\.0/);
  assert.doesNotMatch(readmeEn, /#v1\.4\.0/);
});
