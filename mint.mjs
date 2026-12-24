#!/usr/bin/env node
// mint — deterministic versioning CLI. Impurity (clock, filesystem, git) lives
// here at the edge; plan.mjs stays a pure function.
//
//   mint plan    [--dir .release] [--date YYYY-MM-DD] [--json]   preview the next release
//   mint version [--dir .release] [--date YYYY-MM-DD]            apply: bump manifest + CHANGELOG, consume intents
//   mint release [--dry-run] [--no-push] [--no-attest]           cut the v<version> tag + emit release provenance
//   mint attest  [--out <path>]                                  (re)emit the in-toto release Statement (CI signs it)
//   mint check                                                   fail if manifests disagree or CHANGELOG lacks the version
// A verbspec-typed CLI/MCP surface (mirroring string-audit's audit.mjs/mcp.mjs)
// is a follow-up; this skeleton wires the verbs directly against the Zod core.
import { readFile, writeFile, unlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { plan, changelogEntry } from "./plan.mjs";
import { loadIntents } from "./intents.mjs";
import { releaseStatement, statementDigest } from "./release.mjs";

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const gitOk = (...a) => { try { execFileSync("git", a, { stdio: "ignore" }); return true; } catch { return false; } };
// `git config --get <key>` EXITS 1 when the key is simply unset, which is the
// normal state on a default git install — so reading one through `git()` throws
// rather than returning "". Every optional-config read goes through this.
const gitVal = (...a) => { try { return execFileSync("git", a, { encoding: "utf8" }).trim(); } catch { return ""; } };

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? "") : null;
};
const has = (name) => args.includes(name);

const today = () => new Date().toISOString().slice(0, 10); // wall-clock confined to the CLI edge
const dir = flag("--dir") ?? ".release";
const date = flag("--date") ?? today();

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

// The version lives in whichever manifest a repo uses: deno.json (Deno),
// jsr.json (JSR-from-npm), or package.json (npm). A repo may carry several kept
// in lockstep. Detect the first present one that declares a version.
const MANIFESTS = ["deno.json", "jsr.json", "package.json"];

async function currentVersion() {
  for (const path of MANIFESTS) {
    try {
      const m = await readJson(path);
      if (m.version) return m.version;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  throw new Error(
    `no manifest with a version field (looked for: ${MANIFESTS.join(", ")})`,
  );
}

async function cmdPlan() {
  const intents = await loadIntents(dir);
  const p = plan({ currentVersion: await currentVersion(), intents, date });
  if (has("--json")) {
    process.stdout.write(JSON.stringify(p, null, 2) + "\n");
    return;
  }
  if (p.bump == null) {
    console.log(`mint: no intents in ${dir}/ — nothing to release (stays ${p.currentVersion})`);
    return;
  }
  console.log(`mint plan — ${p.currentVersion} → ${p.nextVersion}  (${p.bump}, ${intents.length} intent${intents.length !== 1 ? "s" : ""})\n`);
  console.log(p.entry);
}

async function cmdVersion() {
  const intents = await loadIntents(dir);
  const p = plan({ currentVersion: await currentVersion(), intents, date });
  if (p.bump == null) {
    console.log(`mint: no intents in ${dir}/ — nothing to release`);
    return;
  }

  // Bump every manifest present (deno.json / jsr.json / package.json) in
  // lockstep, preserving 2-space JSON.
  const bumped = [];
  for (const path of MANIFESTS) {
    try {
      const m = await readJson(path);
      m.version = p.nextVersion;
      await writeFile(path, JSON.stringify(m, null, 2) + "\n");
      bumped.push(path);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  if (bumped.length === 0) {
    throw new Error(
      `no manifest to bump (looked for: ${MANIFESTS.join(", ")})`,
    );
  }
  // Keep an npm lockfile in lockstep if present.
  try {
    const lock = await readJson("package-lock.json");
    lock.version = p.nextVersion;
    if (lock.packages?.[""]) lock.packages[""].version = p.nextVersion;
    await writeFile("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  // Prepend the entry to CHANGELOG.md (create with a header if absent).
  let changelog = "";
  try { changelog = await readFile("CHANGELOG.md", "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; changelog = "# Changelog\n"; }
  const head = changelog.startsWith("# ") ? changelog.slice(0, changelog.indexOf("\n") + 1) : "# Changelog\n";
  const rest = changelog.slice(head.length).replace(/^\n+/, "");
  await writeFile("CHANGELOG.md", `${head}\n${p.entry}\n${rest}`.replace(/\n{3,}/g, "\n\n"));

  // Consume the intents.
  for (const i of intents) if (i.file) await unlink(i.file);

  console.log(`mint: ${p.currentVersion} → ${p.nextVersion} (${p.bump}). Updated ${bumped.join(" + ")} + CHANGELOG.md, consumed ${intents.length} intent(s).`);
  console.log(`Next: commit, then \`mint release\` to cut the tag + emit release provenance.`);
}

// The GitHub Actions OIDC issuer enforced by the bounded-systems keyless flow.
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";

// The CI signing identity, derived from the GitHub Actions environment. Returns
// null outside CI (no GITHUB_REPOSITORY) — the statement is then UNSIGNED and the
// release record carries `builder: null`. Mirrors the sites' provenance builder.
function ciBuilder() {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) return null;
  return {
    repository,
    commit: process.env.GITHUB_SHA ?? "",
    ref: process.env.GITHUB_REF ?? "",
    runId: process.env.GITHUB_RUN_ID ?? "",
    workflowRef: process.env.GITHUB_WORKFLOW_REF ?? "",
    issuer: OIDC_ISSUER,
  };
}

// Assemble the in-toto release Statement from repo state. Impure at the edge
// (reads package.json + CHANGELOG + git HEAD + CI env); delegates the pure shape
// to release.mjs. Throws with a CLI-friendly message on a missing changelog entry.
async function gatherStatement() {
  const version = await currentVersion();
  const tag = `v${version}`;

  let changelog = "";
  try { changelog = await readFile("CHANGELOG.md", "utf8"); } catch { /* none */ }
  const entry = changelogEntry(changelog, version);
  if (!entry) throw new Error(`no CHANGELOG.md entry for ${version} — run \`mint version\` first.`);

  const commit = git("rev-parse", "HEAD");
  // Producer is mint itself, not the consumer package; pin a ref when CI sets one.
  const producer = `@bounded-systems/mint${process.env.MINT_REF ? `@${process.env.MINT_REF}` : ""}`;
  const stmt = releaseStatement({ version, tag, commit, date, changelog: entry, producer, builder: ciBuilder() });
  return { stmt, tag, entry, version };
}

// (Re)emit the in-toto release Statement to stdout (or --out <path>). Pure +
// deterministic for a given repo state; CI keyless-signs the emitted file with
// cosign. Same record `mint release` writes — exposed on its own so release.yml
// can regenerate it after the tag push and sign it.
async function cmdAttest() {
  const { stmt, tag } = await gatherStatement();
  const text = JSON.stringify(stmt, null, 2) + "\n";
  const out = flag("--out");
  if (out) {
    await writeFile(out, text);
    console.error(`mint: wrote release statement for ${tag} → ${out} (${statementDigest(stmt).slice(0, 12)})`);
  } else {
    process.stdout.write(text);
  }
}

// Cut the release tag AND emit its provenance. Signs the tag when git signing is
// configured (else an annotated tag with a warning); the annotation is the
// changelog entry. Alongside the tag it writes the in-toto release Statement
// (tag → version plan → commit) to `<tag>.intoto.json` — UNSIGNED locally;
// keyless-signed by release.yml in CI (cosign, OIDC). --dry-run previews without
// touching git; --remote sets the push target (default origin); --no-push skips
// pushing; --no-attest skips the provenance file; --attest <path> overrides it.
async function cmdRelease() {
  const dryRun = has("--dry-run");
  const noPush = has("--no-push");
  const noAttest = has("--no-attest");
  const remote = flag("--remote") ?? "origin";

  let gathered;
  try { gathered = await gatherStatement(); }
  catch (e) { console.error(`mint release: ${e.message}`); process.exit(1); }
  const { stmt, tag, entry } = gathered;
  const attestPath = flag("--attest") ?? `${tag}.intoto.json`;
  const stmtText = JSON.stringify(stmt, null, 2) + "\n";
  const signedStatement = stmt.predicate.builder != null; // CI ⇒ keyless-signed downstream
  // gitVal, not git: an unset commit.gpgsign is not an error, it is the default.
  // Reading it through `git()` made `mint release` die with
  // `Command failed: git config --get commit.gpgsign` on any machine that had
  // not opted into commit signing — i.e. the documented laptop path was broken
  // for anyone whose git config did not happen to set it (#45).
  const signedTag = gitVal("config", "--get", "commit.gpgsign") === "true" || gitOk("config", "--get", "user.signingkey");
  const tagExists = gitOk("rev-parse", tag);
  const dirty = git("status", "--porcelain");

  // --dry-run is a pure preview: it never touches git, so the mutation guards
  // (clean tree, tag absent) are surfaced as warnings instead of hard failures.
  if (dryRun) {
    console.log(`mint release (dry run): would create ${signedTag ? "signed" : "annotated"} tag ${tag} and ${noPush ? "skip push" : `push to ${remote}`}.`);
    if (!noAttest) console.log(`mint release (dry run): would write release provenance → ${attestPath} (${statementDigest(stmt).slice(0, 12)}, ${signedStatement ? "CI keyless-signs it" : "unsigned — signing is CI-only"}).`);
    if (tagExists) console.log(`mint release (dry run): note — tag ${tag} already exists; a real release would refuse.`);
    if (dirty) console.log("mint release (dry run): note — working tree not clean; a real release would refuse.");
    console.log("");
    console.log(entry.trimEnd());
    if (!noAttest) { console.log("\n--- in-toto release Statement (preview) ---"); process.stdout.write(stmtText); }
    return;
  }

  // Guards for the real path: tag not already present, clean git tree.
  if (tagExists) { console.error(`mint release: tag ${tag} already exists.`); process.exit(1); }
  if (dirty) { console.error("mint release: working tree not clean — commit the release first."); process.exit(1); }

  // --cleanup=verbatim: git's default for a tag message is --cleanup=strip, which
  // deletes every line starting with `#` — so the entry's `## <version>` and
  // `### <bump>` headings were being dropped from every tag mint has ever cut
  // (#45), and with them the only marker of which changes were minor and which
  // were patches.
  git("tag", signedTag ? "-s" : "-a", tag, "--cleanup=verbatim", "-m", entry);
  console.log(`mint: created ${signedTag ? "signed" : "annotated (unsigned — no git signing key configured)"} tag ${tag}`);
  if (!noAttest) {
    await writeFile(attestPath, stmtText);
    console.log(`mint: wrote release provenance → ${attestPath}${signedStatement ? "" : " (unsigned — keyless signing runs in CI)"}`);
  }
  if (!noPush) { git("push", remote, tag); console.log(`mint: pushed ${tag} to ${remote}`); }
  console.log(`Next: release.yml keyless-signs the statement (cosign, OIDC) + attaches it to the GitHub release. Verify with \`cosign verify-blob\` / \`gh attestation verify\`.`);
}

// Refuse the two states a hand-edited version leaves behind and `mint version`
// never does: manifests that disagree, and a version with no changelog entry.
// The entry test is changelogEntry, the one `mint release` applies, so the two
// cannot differ on what counts as an entry. Manifest text is printed JSON-quoted:
// it is the caller's, and a raw newline could forge a workflow command.
async function cmdCheck() {
  const refuse = (why) => { console.error(`mint check: ${why}`); process.exit(1); };
  const version = await currentVersion();

  // `private: true` earns no pass: `mint version` bumps those manifests too. A
  // manifest with no version claims nothing, so it cannot disagree.
  const declared = [];
  for (const path of MANIFESTS) {
    try {
      const m = await readJson(path);
      if (m.version) declared.push({ path, version: m.version });
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  if (declared.some((d) => d.version !== version)) {
    refuse(`manifests disagree on the version: ${declared.map((d) => `${d.path} has ${JSON.stringify(d.version)}`).join(", ")}. Set them to the same version; \`mint version\` keeps them in step.`);
  }

  // No file is not a missing entry: a repo that has yet to release has none, and
  // `mint version` creates it. `mint release` still refuses to cut without one.
  let changelog;
  try { changelog = await readFile("CHANGELOG.md", "utf8"); }
  catch (e) {
    if (e.code !== "ENOENT") throw e;
    console.log(`mint check: ${JSON.stringify(version)} in ${declared.length} manifest(s); no CHANGELOG.md, so no entry to check.`);
    return;
  }
  // 0.0.0 is the documented seed for a first release, never itself released.
  if (version !== "0.0.0" && !changelogEntry(changelog, version)) {
    refuse(`CHANGELOG.md has no \`## <version>\` entry for ${JSON.stringify(version)}. Do not bump by hand: restore the version and add a .release/ intent, and \`mint version\` writes both. If this version is already released, add its entry.`);
  }
  console.log(`mint check: ${JSON.stringify(version)} in ${declared.length} manifest(s) and CHANGELOG.md agree.`);
}

const COMMANDS = { plan: cmdPlan, version: cmdVersion, release: cmdRelease, attest: cmdAttest, check: cmdCheck };

if (!cmd || cmd === "--help" || cmd === "-h" || !COMMANDS[cmd]) {
  const known = Object.keys(COMMANDS).join(" | ");
  console.log(`mint — deterministic versioning\n\n  mint <${known}> [--dir .release] [--date YYYY-MM-DD] [--json]\n`);
  process.exit(cmd && !COMMANDS[cmd] ? 1 : 0);
}

await COMMANDS[cmd]();
