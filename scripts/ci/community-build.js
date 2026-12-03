#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { resolveOfficialPackage, verifyIndexedFile } = require("../lib/upstream-linux-package.js");
const { chooseRelease, completeRelease, publish } = require("./community-build-release.js");
const { officialIdentity, requireLicense, checkPackageUpdate, verifyPublishedHistory, POLICY } = require("./community-official-trigger.js");
const REPOSITORY = "https://persistent.oaistatic.com/codex-app-prod/linux/deb";
const digest = (input) => crypto.createHash("sha256").update(input).digest("hex");

function identity(source, metadata, features) {
  if (!/^[0-9a-f]{40}$/.test(source)) throw new Error("Invalid source commit");
  if (!["amd64", "arm64"].includes(metadata.architecture)
      || !/^[0-9a-f]{64}$/.test(metadata.sha256)
      || metadata.package !== "chatgpt" || metadata.repository !== REPOSITORY) {
    throw new Error("Invalid official package identity");
  }
  return digest(JSON.stringify({ schema: 1, source, architecture: metadata.architecture,
    upstreamSha256: metadata.sha256, version: metadata.version,
    featuresSha256: digest(features), withUpdater: true }));
}

function requireSamePackage(expected, actual) {
  for (const key of ["repository", "package", "architecture", "version", "repositoryPath", "sha256", "size", "signatureFingerprint", "packagesSha256", "inReleaseSha256"]) {
    if (expected[key] !== actual[key]) throw new Error(`Signed package changed during build: ${key}`);
  }
}

const api = (endpoint, paginate = false) => JSON.parse(execFileSync("gh",
  ["api", ...(paginate ? ["--paginate", "--slurp"] : []), endpoint],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
const writeJson = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
const summary = (text) => fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);

function requireCandidateProvenance(info, env) {
  if (!/^\d+$/.test(env.CANDIDATE_RUN_ID || "") || !/^[a-f0-9]{40}$/.test(env.RUN_SOURCE_SHA || "")
      || !["amd64", "arm64"].includes(env.BUILD_ARCH)
      || info.source !== env.RUN_SOURCE_SHA || info.workflowRun !== env.CANDIDATE_RUN_ID
      || info.metadata?.architecture !== env.BUILD_ARCH || !/^[a-f0-9]{64}$/.test(info.key || "")
      || info.artifactName !== `community-deb-${env.BUILD_ARCH}-${info.key}`
      || info.artifactName !== env.CANDIDATE_ARTIFACT) {
    throw Error("Artifact does not match the selected candidate run, source, and architecture");
  }
  return info;
}

async function main() {
  const command = process.argv[2];
  const dir = path.resolve(process.env.BUILD_STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const planFile = path.join(dir, "plan.json");
  if (command === "plan") {
    const source = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (source !== process.env.SOURCE_SHA) throw new Error("Checkout differs from synchronized source");
    const arch = process.env.BUILD_ARCH;
    if (!["amd64", "arm64"].includes(arch)) throw new Error("Unsupported architecture");
    const metadata = await resolveOfficialPackage({ architecture: arch, repository: REPOSITORY,
      outputDir: path.join(dir, "metadata"), metadataPath: path.join(dir, "metadata.json"),
      keyBase64Path: "assets/openai-codex-linux-repository-key.gpg.base64", metadataOnly: true });
    const upstreamKey = officialIdentity(metadata);
    const policy = JSON.parse(fs.readFileSync(POLICY, "utf8"));
    const pages = api(`repos/${process.env.GITHUB_REPOSITORY}/releases?per_page=100`, true);
    verifyPublishedHistory(pages.flat(), id => execFileSync("gh", ["api", "-H", "Accept: application/octet-stream",
      `repos/${process.env.GITHUB_REPOSITORY}/releases/assets/${id}`]));
    const isNewPackage = checkPackageUpdate(metadata, policy, pages.flat());
    const prior = pages.flat().find(r => r.tag_name === `official-${upstreamKey}` && !r.draft);
    if (prior) {
      const priorKey = /<!-- community-build-key:([a-f0-9]{64}) -->/.exec(prior.body || "")?.[1];
      if (!priorKey || !completeRelease(prior, priorKey, arch)
          || !prior.body?.includes(`<!-- official-package:${upstreamKey} -->`)) throw Error("Conflicting or incomplete official package Release");
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "build=false\n");
      summary("This official package is already published; wrapper/source changes do not republish it.");
      return;
    }
    if (pages.flat().some(r => r.tag_name === `official-${upstreamKey}` && r.draft)) {
      summary("Unpublished draft requires recovery of the original artifact/run; it has NOT been published.");
      throw Error("Pending draft cannot be rebuilt or silently skipped; recover original candidate artifacts");
    }
    if (!isNewPackage) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "build=false\n");
      summary("Official package already observed in verified baseline/history; no historical backfill.");
      return;
    }
    const licenseEvidence = requireLicense(policy, metadata);
    const features = fs.readFileSync(process.env.CODEX_LINUX_FEATURES_CONFIG);
    const key = identity(source, metadata, features);
    const artifactName = `community-deb-${arch}-${key}`;
    const previous = chooseRelease(pages.flat(), key, arch, false);
    writeJson(planFile, { source, metadata, upstreamKey, licenseEvidence, key, artifactName, featuresSha256: digest(features) });
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `build=${!previous}\nartifact_name=${artifactName}\n`);
    summary(`### ${arch}: ${previous ? "Unchanged; reuse Release / 无变化，复用已发布版本" : "Build / 构建"}\n\nOfficial version: \`${metadata.version}\`\n\nSource: \`${source}\`\n\nOfficial SHA-256: \`${metadata.sha256}\``);
    if (previous) summary(`\n[Existing download / 已有下载](${previous.html_url})`);
    return;
  }
  if (command === "publish-from-artifact") {
    const info = JSON.parse(fs.readFileSync(path.join(process.env.COMMUNITY_ARTIFACT_DIR, "build-info.json"), "utf8"));
    const plan = requireCandidateProvenance(info, process.env);
    const url = publish(plan, { ...process.env, GITHUB_RUN_ID: process.env.CANDIDATE_RUN_ID });
    summary(`\n[Release / 发布版本](${url})`);
    return;
  }
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  if (command === "publish") {
    const url = publish(plan);
    summary(`\n[Release / 发布版本](${url})`);
    return;
  }
  if (command === "download") {
    const metadata = await resolveOfficialPackage({ architecture: plan.metadata.architecture,
      repository: REPOSITORY, outputDir: path.join(dir, "download"),
      metadataPath: path.join(dir, "download.json"),
      keyBase64Path: "assets/openai-codex-linux-repository-key.gpg.base64" });
    requireSamePackage(plan.metadata, metadata);
    verifyIndexedFile(metadata.path, plan.metadata, "Official package");
    process.stdout.write(`${metadata.path}\n`);
    return;
  }
  if (command === "record") {
    const output = path.resolve("community-artifacts");
    const debs = fs.readdirSync(output).filter((f) => f.endsWith(".deb"));
    if (debs.length !== 1) throw new Error("Expected one verified deb");
    const provenance = { ...plan, workflowRun: process.env.GITHUB_RUN_ID,
      upstream: plan.metadata, withUpdater: true, cleanupCommand: "codex-update-manager clean-cache --dry-run",
      createdAt: new Date().toISOString(), deb: debs[0] };
    writeJson(path.join(output, "build-info.json"), provenance);
    fs.writeFileSync(path.join(output, "README.txt"),
      "ChatGPT Community for Linux\n\nContains the automatic cache-cleanup updater and one recorded rollback backup policy.\nOptional Linux features are disabled in this baseline build.\n\nVerify: sha256sum -c SHA256SUMS\nInstall manually on a compatible Debian/Ubuntu system: sudo apt install ./codex-desktop_*.deb\nThis workflow does not install or restart your local app.\nSource and signed official package hashes: build-info.json\n");
    const names = fs.readdirSync(output).filter((f) => f !== "SHA256SUMS").sort();
    fs.writeFileSync(path.join(output, "SHA256SUMS"), names.map((f) =>
      `${digest(fs.readFileSync(path.join(output, f)))}  ${f}\n`).join(""));
    summary(`\nVerified deb: \`${debs[0]}\`\n\nIncludes updater, service and clean-cache command. Optional features are disabled. Artifacts expire after 14 days.`);
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}
if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
module.exports = { identity, requireSamePackage, requireCandidateProvenance };
