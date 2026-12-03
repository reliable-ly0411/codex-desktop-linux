"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {requireCandidateProvenance} = require("./community-build.js");
const workflow = name => fs.readFileSync(path.join(__dirname, "../../.github/workflows", name), "utf8");
const events = source => source.split(/\n'?on'?:\n/)[1].split("\npermissions:")[0];
test("scheduled sync never plans, builds or publishes packages", () => {
  const source = workflow("sync-upstream.yml");
  assert.match(events(source), /schedule:/);
  assert.match(events(source), /workflow_dispatch:/);
  assert.doesNotMatch(events(source), /push:|workflow_run:/);
  assert.match(source, /sync-community-fork.sh/);
  assert.doesNotMatch(source, /community-build\.js (plan|publish|download)|upload-artifact|community-build-deb.sh\n\s*-/);
});
test("build and publish are manual and build credentials cannot write releases", () => {
  const build = workflow("build-community-deb.yml"), publish = workflow("publish-community-deb.yml");
  for (const source of [build, publish]) {
    assert.match(events(source), /workflow_dispatch:/);
    assert.doesNotMatch(events(source), /push:|schedule:|workflow_run:|pull_request:/);
  }
  assert.doesNotMatch(build, /contents: write|community-build\.js publish|git push/);
  assert.match(build, /upload-artifact/);
  assert.match(publish, /gh run download/);
  assert.match(publish, /git merge-base --is-ancestor/);
  assert.match(publish, /publish-from-artifact/);
  assert.doesNotMatch(publish, /community-build-deb.sh|community-build\.js plan|upload-artifact/);
});
test("publish evidence must match run, source, architecture and artifact key", () => {
  const source = "a".repeat(40), key = "b".repeat(64), artifactName = `community-deb-amd64-${key}`;
  const env = { CANDIDATE_RUN_ID: "123", RUN_SOURCE_SHA: source, BUILD_ARCH: "amd64", CANDIDATE_ARTIFACT: artifactName };
  const info = { source, key, artifactName, workflowRun: "123", metadata: {architecture: "amd64"} };
  assert.equal(requireCandidateProvenance(info, env), info);
  for (const bad of [{ source: "c".repeat(40) }, { workflowRun: "124" }, { artifactName: "different" }, { metadata: {architecture: "arm64"} }]) {
    assert.throws(() => requireCandidateProvenance({...info, ...bad}, env));
  }
});
