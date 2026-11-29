// Builds the versions of the update chain (EMU-341; update-chain.mjs runs it): each one the test variant
// (tools/dist.mjs build --kind test) of a commit under a version of its own, and its file as a release carries it for
// this system (the zip of the app on macOS, setup.exe on Windows), made by that commit's own packaging. No window opens
// and nothing is installed: the output is a folder that update-chain.mjs takes.
//
//   node test/update-chain/build.mjs <work folder> [<commit>[=<version>]]... [--from <repository>] [--plan]
//   node test/update-chain/build.mjs <work folder> --steps <steps.json>
//
// Without commits, the chain people's copies take: 0.1.0-beta.5 (the last release of data folder format 1), then
// 0.1.0-beta.6 (format 2), then this tree's HEAD under a version above beta.6 (its own when that is newer, else
// "<beta.6>.chain"). A commit without "=<version>" keeps the version in its packages/app/package.json; the versions
// must rise from one to the next, as the update offers only a newer one. --from names another git repository the
// commits are in (the public repository's release tags, fetched: its tree has packages/ at the top, the internal one
// under emulator/; either is taken). --plan says what would be built and builds nothing.
//
// --steps (the release's rehearsal, tools/release/update-chain.mjs, EMU-368): the steps in a file, in order, each one
//   { repo, commit, version? }             built as above, from that repository; only its file is kept
//   { app, version, commit, format }       a test variant already built (the release's own): only its file is made,
//                                          by this tree's packaging
//   { file, version, commit, format }      a file made before (a cached one): taken as it is
// and chain.json says which were built here ("built": true), so that the caller can keep their files.
//
// Each commit is checked out as a git worktree in <work>/src-<n> (removed after its build), with packages/app's
// node_modules of this tree (an APFS clone on macOS, a junction on Windows) when the commit names the same Electron, else
// its own (npm ci there: network and about a minute more).
// <work>/chain.json lists the versions: { platform, arch, asset, steps: [{ commit, version, format, app, file }] }.
// <work> must lie outside the repository, and on a disk with room: about 1.2 GB a version (2 min each on an M-series
// Mac, 18.11). After a release, DEFAULT_CHAIN moves on: the last release of the oldest data folder format people may
// still have, the last release, HEAD.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { execProgram } from "../../../engine/programs.mjs";
import { compareVersions, versionText } from "../../src/update-check.mjs";
import { updateAssetFor } from "../../src/update-manifest.mjs";

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The default chain: the release commits (docs/release.md, its table of releases; agents-log.md) and HEAD. */
export const DEFAULT_CHAIN = Object.freeze(["aa1b8a02", "826b3156", "HEAD"]);

const gitIn = (repo) => (args) => execProgram("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

/** "<commit>" or "<commit>=<version>": { commit, version | null }. */
export function parseSpec(text) {
  const at = text.indexOf("=");
  const commit = at < 0 ? text : text.slice(0, at);
  const version = at < 0 ? null : text.slice(at + 1);
  if (!/^[0-9A-Za-z._/~^-]+$/.test(commit)) throw new Error(`Not a commit: ${JSON.stringify(commit)}`);
  if (version !== null && versionText(version) !== version) throw new Error(`Not a version: ${JSON.stringify(version)} (as 0.1.0-beta.7)`);
  return { commit, version };
}

/**
 * Where emulator/ is in a commit of `git`'s repository: "emulator/" in the internal one, "" in the public one (its
 * tree is the export of emulator/).
 */
export function prefixAt(git, commit) {
  try {
    git(["cat-file", "-e", `${commit}:emulator/packages/app/package.json`]);
    return "emulator/";
  } catch {
    return "";
  }
}

/** What a commit's version is: { commit (full), prefix, version (package.json's), format, electron }. */
export function readCommit(git, commit) {
  const full = git(["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  const prefix = prefixAt(git, full);
  const show = (file) => git(["show", `${full}:${prefix}${file}`]);
  const app = JSON.parse(show("packages/app/package.json"));
  const format = Number(/export const FORMAT = (\d+);/.exec(show("packages/server/data-folder.mjs"))?.[1]);
  return { commit: full, prefix, version: app.version, format, electron: app.devDependencies?.electron ?? null };
}

/** Versions rise from one step to the next: the update offers only a newer one. */
export function risingProblem(steps) {
  for (let i = 1; i < steps.length; i++) {
    const [before, step] = [steps[i - 1], steps[i]];
    if (!(compareVersions(step.version, before.version) > 0)) return `${step.version} (${String(step.commit).slice(0, 8)}) is not newer than ${before.version} (${String(before.commit).slice(0, 8)}): the update offers only a newer version.`;
  }
  return null;
}

/**
 * What each step is: { commit (full), prefix, version, format, electron }, read from the commit with `git` (a function
 * of git's arguments). Versions must rise; a step without a version takes its package.json's, and the last step of the
 * default chain (HEAD) one above the step before it when its own is not.
 */
export function planChain(specs, { git, defaults = specs.length === 0 }) {
  const wanted = (defaults ? DEFAULT_CHAIN.map((commit) => ({ commit, version: null })) : specs.map(parseSpec));
  if (wanted.length < 2) throw new Error("A chain is two versions at least: the one installed and the one it updates to.");
  const steps = [];
  for (const [i, { commit, version }] of wanted.entries()) {
    const read = readCommit(git, commit);
    let chosen = version ?? read.version;
    const before = steps.at(-1);
    if (defaults && i === wanted.length - 1 && version === null && before && !(compareVersions(chosen, before.version) > 0)) chosen = `${before.version}.chain`;
    const step = { ...read, version: chosen };
    const problem = risingProblem([...steps.slice(-1), { ...step, commit }]);
    if (problem) throw new Error(problem);
    steps.push(step);
  }
  return steps;
}

/** packages/app/node_modules of this tree in `appDir` of a worktree: a clone of the files on macOS, a junction on Windows. */
function lendNodeModules(appDir) {
  const from = path.join(APP_DIR, "node_modules");
  const to = path.join(appDir, "node_modules");
  if (!existsSync(path.join(from, "electron"))) throw new Error(`${from} has no Electron: npm ci in packages/app first.`);
  if (process.platform === "win32") symlinkSync(from, to, "junction");
  else if (process.platform === "darwin") execFileSync("/bin/cp", ["-cR", from, to]);
  else cpSync(from, to, { recursive: true });
}

/** Takes the lent node_modules out of a worktree's `appDir`: a junction (or link) is unlinked, never followed. */
export function unlendNodeModules(appDir, { lstat = lstatSync, unlink = unlinkSync, rmdir = rmdirSync } = {}) {
  const at = path.join(appDir, "node_modules");
  let stat;
  try {
    stat = lstat(at);
  } catch {
    return "none";
  }
  if (!stat.isSymbolicLink()) return "copy";
  try {
    unlink(at);
  } catch {
    // A junction on Windows is a directory to unlink: rmdir takes the junction itself, not what it points to.
    rmdir(at);
  }
  return "unlinked";
}

/**
 * This system's file of a built app, as a release carries it, made by the packaging of `appDir` (the commit's own for
 * a built step, this tree's for the release's own test variant): the zip of the app on macOS, setup.exe on Windows.
 */
async function packFile({ appDir, app, version, file, scratch, log }) {
  mkdirSync(path.dirname(file), { recursive: true });
  const packaging = (name) => import(pathToFileURL(path.join(appDir, "tools", "packaging", name)).href);
  if (process.platform === "darwin") (await packaging("macos.mjs")).zipApp(app, file);
  else {
    mkdirSync(scratch, { recursive: true });
    (await packaging("windows.mjs")).buildSetup({ appFolder: app, work: scratch, out: file, version, log });
  }
  return file;
}

async function buildStep(step, n, { work, git, log }) {
  const src = path.join(work, `src-${n}`);
  const out = path.join(work, `out-${n}`);
  rmSync(src, { recursive: true, force: true });
  git(["worktree", "add", "--detach", "--force", src, step.commit]);
  const appDir = path.join(src, ...step.prefix.split("/").filter(Boolean), "packages", "app");
  try {
    const pkg = JSON.parse(readFileSync(path.join(appDir, "package.json"), "utf8"));
    const ours = JSON.parse(readFileSync(path.join(APP_DIR, "package.json"), "utf8")).devDependencies.electron;
    if (pkg.devDependencies.electron === ours) lendNodeModules(appDir);
    else {
      // Another Electron than this tree's: the commit's own packages, as its release was built (npm ci from its lock,
      // before the version below changes package.json).
      log(`${n}: ${step.commit.slice(0, 8)} names Electron ${pkg.devDependencies.electron}, this tree ${ours}: npm ci there`);
      execProgram("npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: appDir, stdio: "inherit" });
      execFileSync(process.execPath, [path.join(appDir, "node_modules", "electron", "install.js")], { cwd: appDir, stdio: "inherit" });
    }
    pkg.version = step.version;
    writeFileSync(path.join(appDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    log(`${n}: building ${step.version} of ${step.commit.slice(0, 8)} (the test variant) into ${out}`);
    execFileSync(process.execPath, [path.join(appDir, "tools", "dist.mjs"), "build", "--kind", "test", "--allow-uncommitted", "--out", out], { cwd: appDir, stdio: "inherit" });
    const target = `${process.platform === "win32" ? "win32" : "darwin"}-${process.arch}`;
    const report = JSON.parse(readFileSync(path.join(out, "reports", `build-test-${target}.json`), "utf8"));
    if (report.version !== step.version) throw new Error(`the build of ${step.commit.slice(0, 8)} says version ${report.version}, not ${step.version}`);
    // The commit's own packaging makes its file, as its release would.
    const file = await packFile({ appDir, app: report.app, version: step.version, file: path.join(work, `v${n}`, updateAssetFor(process.platform, process.arch)), scratch: path.join(out, "work", "setup"), log });
    return { commit: step.commit, version: step.version, format: step.format, electron: step.electron, app: report.app, file, built: true };
  } finally {
    // The built app stays in <out>; the worktree goes. node_modules first, when it is a junction: git would delete
    // through it, into this tree's own packages/app/node_modules.
    unlendNodeModules(appDir);
    git(["worktree", "remove", "--force", src]);
  }
}

/**
 * The steps of a --steps file, each made ready in order: built from its repository's commit, packed from an app built
 * before, or taken as a file. Versions must rise. Resolves with the steps of chain.json.
 */
export async function makeSteps(specs, { work, log, gitOf = gitIn }) {
  if (!Array.isArray(specs) || !specs.length) throw new Error("--steps: a list of steps");
  const planned = specs.map((spec, i) => {
    const what = `step ${i + 1}`;
    if (spec.repo) {
      const read = readCommit(gitOf(spec.repo), spec.commit);
      return { kind: "build", repo: spec.repo, ...read, version: spec.version ?? read.version };
    }
    for (const key of ["version", "commit", "format"]) if (spec[key] === undefined || spec[key] === null) throw new Error(`${what}: no ${key}`);
    if (versionText(spec.version) !== spec.version) throw new Error(`${what}: not a version: ${JSON.stringify(spec.version)}`);
    if (spec.app) return { kind: "pack", ...spec };
    if (spec.file) return { kind: "file", ...spec };
    throw new Error(`${what}: neither repo, app nor file`);
  });
  const problem = risingProblem(planned);
  if (problem) throw new Error(problem);
  const asset = updateAssetFor(process.platform, process.arch);
  const steps = [];
  for (const [i, step] of planned.entries()) {
    const n = i + 1;
    if (step.kind === "build") {
      const built = await buildStep(step, n, { work, git: gitOf(step.repo), log });
      // Only its file is used (update-chain.mjs takes the first version out of it): the built app (about 1 GB) goes.
      rmSync(path.join(work, `out-${n}`), { recursive: true, force: true });
      steps.push({ ...built, app: null });
    }
    else if (step.kind === "pack") {
      log(`${n}: the file of ${step.version}, from ${step.app}`);
      const file = await packFile({ appDir: APP_DIR, app: step.app, version: step.version, file: path.join(work, `v${n}`, asset), scratch: path.join(work, `pack-${n}`), log });
      rmSync(path.join(work, `pack-${n}`), { recursive: true, force: true });
      steps.push({ commit: step.commit, version: step.version, format: step.format, app: step.app, file, built: false });
    } else {
      if (!existsSync(step.file)) throw new Error(`step ${n}: ${step.file} is not there`);
      steps.push({ commit: step.commit, version: step.version, format: step.format, app: null, file: step.file, built: false });
    }
  }
  return steps;
}

function writeChain(at, steps) {
  const chain = { platform: process.platform, arch: process.arch, asset: updateAssetFor(process.platform, process.arch), built: new Date().toISOString(), steps };
  writeFileSync(path.join(at, "chain.json"), `${JSON.stringify(chain, null, 2)}\n`);
  console.log(`${path.join(at, "chain.json")}: ${steps.map((s) => s.version).join(" -> ")}`);
}

const USAGE = "node test/update-chain/build.mjs <work folder> [<commit>[=<version>]]... [--from <repository>] [--plan]\n       node test/update-chain/build.mjs <work folder> --steps <steps.json>";

async function main(argv) {
  const words = [...argv];
  const take = (name) => {
    const at = words.indexOf(name);
    if (at < 0) return null;
    const [, value] = words.splice(at, 2);
    if (!value) throw new Error(`${name} needs a value`);
    return value;
  };
  const plan = words.includes("--plan");
  if (plan) words.splice(words.indexOf("--plan"), 1);
  const stepsFile = take("--steps");
  const from = take("--from");
  const [work, ...specs] = words;
  if (!work || (stepsFile && (specs.length || from || plan))) {
    console.error(USAGE);
    return 2;
  }
  const repo = execProgram("git", ["-C", APP_DIR, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const at = path.resolve(work);
  if (!path.relative(repo, at).startsWith("..") && !path.isAbsolute(path.relative(repo, at))) throw new Error(`${at} lies in the repository: name a folder outside it.`);
  const asset = updateAssetFor(process.platform, process.arch);
  if (!asset) throw new Error(`No update for ${process.platform}-${process.arch}.`);
  if (stepsFile) {
    mkdirSync(at, { recursive: true });
    writeChain(at, await makeSteps(JSON.parse(readFileSync(stepsFile, "utf8")), { work: at, log: (line) => console.log(line) }));
    return 0;
  }
  const git = gitIn(from ? path.resolve(from) : repo);
  const steps = planChain(specs, { git });
  for (const [i, s] of steps.entries()) console.log(`${i + 1}. ${s.version} at ${s.commit.slice(0, 8)}, data folder format ${s.format}, Electron ${s.electron}`);
  if (plan) return 0;
  mkdirSync(at, { recursive: true });
  const built = [];
  for (const [i, step] of steps.entries()) built.push(await buildStep(step, i + 1, { work: at, git, log: (line) => console.log(line) }));
  writeChain(at, built);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e?.message ?? e);
      process.exitCode = 1;
    },
  );
}
