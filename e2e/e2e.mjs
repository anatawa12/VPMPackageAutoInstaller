#!/usr/bin/env node
// VPAI E2E runner. See e2e/README.md.
//
//   node e2e/e2e.mjs setup-hook                         build the renamed Harmony dll for the hook
//   node e2e/e2e.mjs base [--unity <ver>]...            create / refresh base projects (one per Unity version)
//   node e2e/e2e.mjs run [options] [scenario-glob]...   run scenarios in batch mode and compare snapshots
//   node e2e/e2e.mjs open <scenario> [--unity <ver>]    prepare a scenario and open it in the Unity GUI
//   node e2e/e2e.mjs approve [scenario-glob]...         approve the snapshots of the last runs (no Unity)
//   node e2e/e2e.mjs serve                              only serve the fixture repositories
//
// run options: --approve  --jobs <n>  --unity <ver> (repeatable)  --no-build  --timeout <sec>
//              --source <VPAI worktree>  build the installer from another checkout (results can't be approved)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createUnityPackage, listFiles, sha256 } from "./lib/archive.mjs";
import { findFixturePackage, startRepoServer } from "./lib/repo-server.mjs";
import { createNormalizer, INSTALLER_FOLDER, makeSnapshot } from "./lib/snapshot.mjs";

const E2E_ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(E2E_ROOT);
const HOOK_SRC = path.join(E2E_ROOT, "hook");
const HOOK_DEST = "Assets/VpaiE2EHook";
const HARMONY_DLL = path.join(HOOK_SRC, "Anatawa12.VpaiE2E.Harmony.dll");
const SCENARIOS_DIR = path.join(E2E_ROOT, "scenarios");
const FIXTURE_ROOT = path.join(E2E_ROOT, "repo");
const DLL_BUILD_SUBDIR = path.join("Assets", "InstallerSource", "DllBuild~");
const VPAI_DLL_NAME = "com.anatawa12.vpm-package-auto-installer.dll";

// ---------------------------------------------------------------- config

const DEFAULT_CONFIG = {
  workRoot: ".work", // relative to e2e/
  defaultUnity: [],
  editors: {}, // { "<version>": "<path to Unity executable>" }, falls back to Unity Hub default locations
  baseTemplates: {}, // { "<version>" or "*": "<project dir to copy as base>" }, otherwise -createProject
  jobs: 1,
  timeoutSec: 1200,
  setupTimeoutSec: 600, // per setup command
  stableSeconds: 10,
  importIdleSeconds: 3,
  startTimeoutSeconds: 600,
  batchArgs: ["-batchmode", "-nographics"],
  extraArgs: [],
  repoPort: 0,
  logPatterns: undefined, // see lib/snapshot.mjs DEFAULT_LOG_PATTERNS
};

function expandHome(p) {
  return p && p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

function loadConfig() {
  const file = process.env.VPAI_E2E_CONFIG ?? path.join(E2E_ROOT, "e2e.config.json");
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const config = { ...DEFAULT_CONFIG, ...user };
  config.workRoot = path.resolve(E2E_ROOT, expandHome(config.workRoot));
  return config;
}

function unityExecutable(config, version) {
  const configured = config.editors[version];
  if (configured) {
    const p = expandHome(configured);
    if (!fs.existsSync(p)) throw new Error(`editors["${version}"] = ${p} does not exist`);
    return p;
  }
  const candidates =
    process.platform === "darwin"
      ? [`/Applications/Unity/Hub/Editor/${version}/Unity.app/Contents/MacOS/Unity`]
      : process.platform === "win32"
        ? [`C:\\Program Files\\Unity\\Hub\\Editor\\${version}\\Editor\\Unity.exe`]
        : [path.join(os.homedir(), "Unity", "Hub", "Editor", version, "Editor", "Unity")];
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error(`Unity ${version} not found (tried ${candidates.join(", ")}). set editors["${version}"] in e2e.config.json`);
  return found;
}

// ---------------------------------------------------------------- helpers

function parseArgs(argv) {
  const opts = { approve: false, build: true, unity: [], positional: [], jobs: undefined, timeout: undefined, recreate: false, source: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--approve") opts.approve = true;
    else if (a === "--no-build") opts.build = false;
    else if (a === "--recreate") opts.recreate = true;
    else if (a === "--unity") opts.unity.push(argv[++i]);
    else if (a === "--jobs" || a === "-j") opts.jobs = positiveInt(a, argv[++i]);
    else if (a === "--timeout") opts.timeout = positiveInt(a, argv[++i]);
    else if (a === "--source") opts.source = argv[++i];
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  return opts;
}

function positiveInt(option, value) {
  if (!/^[1-9][0-9]*$/.test(value ?? "")) throw new Error(`${option} needs a positive integer, got ${value ?? "nothing"}`);
  return Number(value);
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/** Copies a project, cloning files where the filesystem supports it (APFS, btrfs, XFS, ReFS...). */
function cloneProject(src, dest) {
  const skip = new Set(["Temp", "Logs"]);
  fs.cpSync(src, dest, {
    recursive: true,
    preserveTimestamps: true, // keep Library valid without re-hashing everything
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (s) => !skip.has(path.relative(src, s).split(path.sep)[0]),
  });
}

/** Copies files from src into dest when missing or different. Never deletes. Returns changed count. */
function syncDir(src, dest) {
  let changed = 0;
  for (const rel of listFiles(src)) {
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    const data = fs.readFileSync(from);
    if (fs.existsSync(to) && fs.readFileSync(to).equals(data)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, data);
    changed++;
  }
  return changed;
}

function substitute(value, vars) {
  if (typeof value === "string") return value.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
  return value;
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("VPAI_E2E_") && k !== "VPAI_E2E_CONFIG") delete env[k];
  return { ...env, ...extra };
}

const runningChildren = new Set();
let interrupted = false;

/** Signals the child and the processes it started. runProcess makes each child a process group leader. */
function signalTree(child, signal) {
  if (child.pid == null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (e) {
    // macOS reports EPERM instead of ESRCH when only zombies are left in the group
    if (e.code !== "ESRCH" && e.code !== "EPERM") throw e;
  }
}

function killTree(child) {
  signalTree(child, "SIGTERM");
  // not unref'd: helpers can outlive the main process, so wait for this even after it exited
  if (process.platform !== "win32") setTimeout(() => signalTree(child, "SIGKILL"), 15000);
}

// Children are in their own process groups, so Ctrl+C in the terminal does not reach them.
function killChildrenOnInterrupt() {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      const children = [...runningChildren];
      const finish = () => {
        for (const child of children) signalTree(child, "SIGKILL");
        process.exit(130);
      };
      if (interrupted || children.length === 0) return finish();
      interrupted = true;
      console.log("interrupted, stopping running processes... (again to kill them now)");
      for (const child of children) signalTree(child, "SIGTERM");
      setTimeout(finish, 5000);
    });
  }
}

/** Runs a process without blocking the event loop (the fixture server lives in this process). */
function runProcess(file, args, { cwd, env, timeoutSec, label, stdio = "ignore", windowsVerbatimArguments = false }) {
  if (interrupted) throw new Error("interrupted");
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(file, args, { cwd, env, stdio, windowsVerbatimArguments, detached: process.platform !== "win32" });
    runningChildren.add(child);
    let timedOut = false;
    const timer = timeoutSec
      ? setTimeout(() => {
          timedOut = true;
          console.log(`[${label}] timed out after ${timeoutSec}s, killing it`);
          killTree(child);
        }, timeoutSec * 1000)
      : null;
    child.on("error", (e) => {
      runningChildren.delete(child);
      if (timer) clearTimeout(timer);
      resolve({ code: null, timedOut, error: e, seconds: (Date.now() - started) / 1000 });
    });
    child.on("exit", (code, signal) => {
      runningChildren.delete(child);
      if (timer) clearTimeout(timer);
      resolve({ code, signal, timedOut, seconds: (Date.now() - started) / 1000 });
    });
  });
}

function runUnity(exe, args, { env, timeoutSec, label }) {
  return runProcess(exe, args, { env, timeoutSec, label });
}

/** Finds cmd in PATH with PATHEXT like cmd.exe does (Windows). Returns cmd itself when not found. */
function resolveWindowsCommand(cmd, env, exists = fs.existsSync) {
  if (/[\\/]/.test(cmd) || path.win32.extname(cmd)) return cmd;
  const get = (name) => env[Object.keys(env).find((k) => k.toUpperCase() === name) ?? name];
  const exts = (get("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const dir of (get("PATH") ?? "").split(";").filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.win32.join(dir, cmd + ext.toLowerCase());
      if (exists(candidate)) return candidate;
    }
  }
  return cmd;
}

/**
 * How to spawn a setup command so that every argument arrives exactly as written.
 * Executables get their arguments quoted by Node (no shell). On Windows, .cmd/.bat files need cmd.exe; there
 * each argument is double-quoted, which keeps ^ & | < > and spaces literal. % and ! cannot be protected there.
 */
function setupSpawn(cmd, args, env, platform = process.platform, exists = fs.existsSync) {
  if (platform !== "win32") return { file: cmd, args, windowsVerbatimArguments: false };
  const resolved = resolveWindowsCommand(cmd, env, exists);
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args, windowsVerbatimArguments: false };
  const bad = [resolved, ...args].find((a) => /[%!"\r\n]/.test(a));
  if (bad != null) throw new Error(`setup: ${resolved} is a batch file; its arguments cannot contain % ! " or newlines (got ${JSON.stringify(bad)})`);
  const line = [resolved, ...args].map((a) => `"${a}"`).join(" ");
  const comspec = env[Object.keys(env).find((k) => k.toUpperCase() === "COMSPEC")] ?? "cmd.exe";
  return { file: comspec, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

async function pool(items, jobs, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, async () => {
    while (next < items.length && !interrupted) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results.filter((r) => r !== undefined); // items not started because of an interrupt
}

function diffText(expectedPath, actualPath) {
  const r = spawnSync("git", ["diff", "--no-index", "--no-color", "--", expectedPath, actualPath], { encoding: "utf8" });
  if (r.error) return `(git not available; compare ${expectedPath} and ${actualPath})`;
  const lines = r.stdout.split("\n");
  return lines.length > 200 ? lines.slice(0, 200).join("\n") + `\n... (${lines.length - 200} more lines)` : r.stdout;
}

// ---------------------------------------------------------------- scenarios

function loadScenarios() {
  if (!fs.existsSync(SCENARIOS_DIR)) return [];
  return fs
    .readdirSync(SCENARIOS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(SCENARIOS_DIR, e.name, "scenario.json")))
    .map((e) => {
      const dir = path.join(SCENARIOS_DIR, e.name);
      const s = JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf8"));
      return {
        name: e.name,
        dir,
        description: s.description ?? "",
        unity: s.unity,
        installer: s.installer,
        dialogs: s.dialogs ?? [], // array, or { "<unity version>": [...], "*": [...] }
        platforms: s.platforms, // e.g. ["win32"]; process.platform values
        installed: s.installed ?? [], // fixture packages installed before the run
        upmDependencies: s.upmDependencies ?? {}, // added to the dependencies of Packages/manifest.json
        unavailableZips: s.unavailableZips ?? [], // "<name>@<version>" whose zip returns 404
        requireLoadedModules: s.requireLoadedModules ?? [], // Windows: native modules that must be loaded when the installer runs
        setup: s.setup ?? [],
        expectStatus: s.expectStatus ?? "done",
        checkPaths: s.checkPaths ?? [],
        stableSeconds: s.stableSeconds,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function answersFor(scenario, unity) {
  const d = scenario.dialogs;
  if (Array.isArray(d)) return d;
  const answers = d[unity] ?? d["*"];
  if (!answers) throw new Error(`${scenario.name}: no dialogs for Unity ${unity} (add "${unity}" or "*")`);
  return answers;
}

function platformSkipReason(scenario) {
  if (!scenario.platforms || scenario.platforms.includes(process.platform)) return null;
  return `only for ${scenario.platforms.join(", ")} (this is ${process.platform})`;
}

function globToRegExp(glob) {
  return new RegExp("^" + glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
}

function selectJobs(config, opts) {
  const all = loadScenarios();
  const filters = opts.positional.map(globToRegExp);
  const scenarios = filters.length ? all.filter((s) => filters.some((f) => f.test(s.name))) : all;
  if (scenarios.length === 0) throw new Error(`no scenarios matched (available: ${all.map((s) => s.name).join(", ") || "none"})`);
  const jobs = [];
  for (const scenario of scenarios) {
    const versions = opts.unity.length ? opts.unity : scenario.unity ?? config.defaultUnity;
    if (!versions?.length) throw new Error(`${scenario.name}: no Unity version (set "unity" in scenario.json, defaultUnity in config, or --unity)`);
    for (const unity of versions) jobs.push({ scenario, unity });
  }
  return jobs;
}

// ---------------------------------------------------------------- installer

/** Where the installer is built from: this repository, or --source. */
function vpaiSource(opts) {
  const root = path.resolve(opts.source ?? REPO_ROOT);
  if (!fs.existsSync(path.join(root, DLL_BUILD_SUBDIR))) throw new Error(`${root} is not a VPAI checkout (${DLL_BUILD_SUBDIR} not found)`);
  const git = (...args) => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const commit = git("rev-parse", "HEAD");
  const dirty = commit != null && (git("status", "--porcelain") ?? "") !== "";
  return { path: root, commit, dirty, external: opts.source != null && root !== path.resolve(REPO_ROOT) };
}

const describeSource = (src) => `${src.path} @ ${src.commit ? src.commit.slice(0, 12) : "(not a git checkout)"}${src.dirty ? " (dirty)" : ""}`;

function buildVpaiDll(build, source) {
  const buildDir = path.join(source.path, DLL_BUILD_SUBDIR);
  const dll = path.join(buildDir, "bin", "Release", "netstandard2.0", VPAI_DLL_NAME);
  if (build) {
    console.log(`building VPAI dll from ${describeSource(source)}...`);
    const r = spawnSync("dotnet", ["build", path.join(buildDir, "com.anatawa12.vpm-package-auto-installer.csproj"), "-c", "Release", "-nologo", "-v", "q"], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("dotnet build failed (did you `git submodule update --init`?)");
  }
  if (!fs.existsSync(dll)) throw new Error(`${dll} not found; run without --no-build`);
  return fs.readFileSync(dll);
}

function guidOf(meta) {
  const m = /^guid:\s*([0-9a-f]{32})\s*$/m.exec(meta);
  if (!m) throw new Error("guid not found in meta");
  return m[1];
}

function buildInstaller(dll, config, source) {
  const folderMeta = fs.readFileSync(path.join(source.path, `${INSTALLER_FOLDER}.meta`), "utf8");
  const dllMeta = fs.readFileSync(path.join(source.path, DLL_BUILD_SUBDIR, `${VPAI_DLL_NAME}.meta`), "utf8");
  const configMeta = fs.readFileSync(path.join(source.path, INSTALLER_FOLDER, "config.json.meta"), "utf8");
  return createUnityPackage([
    { guid: guidOf(folderMeta), pathname: INSTALLER_FOLDER, meta: folderMeta },
    { guid: guidOf(dllMeta), pathname: `${INSTALLER_FOLDER}/${VPAI_DLL_NAME}`, meta: dllMeta, asset: dll },
    { guid: guidOf(configMeta), pathname: `${INSTALLER_FOLDER}/config.json`, meta: configMeta, asset: JSON.stringify(config, null, 2) },
  ]);
}

// ---------------------------------------------------------------- commands

function requireHook() {
  if (!fs.existsSync(HARMONY_DLL)) throw new Error(`${HARMONY_DLL} not found. run \`node e2e/e2e.mjs setup-hook\` first`);
}

function cmdSetupHook() {
  const r = spawnSync("dotnet", ["run", "--project", path.join(E2E_ROOT, "tools", "harmony-rename"), "--", HARMONY_DLL, ...process.argv.slice(3)], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}

const baseDir = (config, unity) => path.join(config.workRoot, "base", unity);
const baseReadyMarker = (dir) => `${dir}.ready`;
const baseCreatedMarker = (dir) => `${dir}.created`;

/**
 * New projects may default to .NET Standard; VRChat projects (what VPAI is used in) use .NET Framework (4.x),
 * and the hook references a net472 Harmony. ApiCompatibilityLevel 3 is NET_4_6 (2019) / NET_Unity_4_8 (2022).
 */
function setApiCompatibilityNet4x(dir, unity) {
  const file = path.join(dir, "ProjectSettings", "ProjectSettings.asset");
  const warn = (why) => console.log(`[base ${unity}] warning: ${why}; set the API compatibility level to .NET Framework manually`);
  if (!fs.existsSync(file)) return warn(`${file} not found`);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const i = lines.findIndex((l) => /^\s*apiCompatibilityLevelPerPlatform:/.test(l));
  if (i < 0) return warn("apiCompatibilityLevelPerPlatform not found in ProjectSettings.asset");
  const indent = /^(\s*)/.exec(lines[i])[1];
  if (/:\s*\{\}\s*$/.test(lines[i])) {
    lines.splice(i, 1, `${indent}apiCompatibilityLevelPerPlatform:`, `${indent}  Standalone: 3`);
  } else {
    let j = i + 1;
    let found = false;
    for (; j < lines.length && /^(\s*)/.exec(lines[j])[1].length > indent.length && lines[j].trim(); j++) {
      if (/^\s*Standalone:/.test(lines[j])) {
        lines[j] = lines[j].replace(/Standalone:.*/, "Standalone: 3");
        found = true;
      }
    }
    if (!found) lines.splice(i + 1, 0, `${indent}  Standalone: 3`);
  }
  for (let k = 0; k < lines.length; k++) lines[k] = lines[k].replace(/^(\s*apiCompatibilityLevel:) \d+\s*$/, "$1 3");
  fs.writeFileSync(file, lines.join("\n"));
  console.log(`[base ${unity}] API compatibility level set to .NET Framework (4.x)`);
}

async function cmdBase(config, opts) {
  requireHook();
  const versions = opts.unity.length ? opts.unity : config.defaultUnity;
  if (!versions.length) throw new Error("no Unity version (use --unity or defaultUnity in config)");
  for (const unity of versions) {
    const exe = unityExecutable(config, unity);
    const dir = baseDir(config, unity);
    const env = cleanEnv({});
    // A marker instead of creating elsewhere and renaming: on Windows the folder can stay locked after Unity exited.
    const created = fs.existsSync(dir) && (fs.existsSync(baseCreatedMarker(dir)) || fs.existsSync(baseReadyMarker(dir)));
    if (opts.recreate || !created) {
      rmrf(baseReadyMarker(dir));
      rmrf(baseCreatedMarker(dir));
      rmrf(dir);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const template = config.baseTemplates[unity] ?? config.baseTemplates["*"];
      if (template) {
        console.log(`[base ${unity}] copying template ${template}`);
        cloneProject(path.resolve(E2E_ROOT, expandHome(template)), dir);
      } else {
        console.log(`[base ${unity}] creating project`);
        const r = await runUnity(exe, [...config.batchArgs, "-quit", "-createProject", dir, "-logFile", `${dir}.create.log`], { env, label: `base ${unity}` });
        if (r.code !== 0) throw new Error(`creating project failed (exit ${r.code}); see ${dir}.create.log`);
        setApiCompatibilityNet4x(dir, unity);
      }
      fs.writeFileSync(baseCreatedMarker(dir), new Date().toISOString() + "\n");
    }
    // the base is usable only after a successful import with the current hook
    rmrf(baseReadyMarker(dir));
    const changed = syncDir(HOOK_SRC, path.join(dir, HOOK_DEST));
    console.log(`[base ${unity}] hook synced (${changed} file(s) updated); importing...`);
    const r = await runUnity(exe, [...config.batchArgs, "-quit", "-projectPath", dir, "-logFile", `${dir}.import.log`], { env, label: `base ${unity}` });
    if (r.code !== 0) throw new Error(`opening base project failed (exit ${r.code}); see ${dir}.import.log`);
    fs.writeFileSync(baseReadyMarker(dir), new Date().toISOString() + "\n");
    console.log(`[base ${unity}] ready: ${dir} (${r.seconds.toFixed(0)}s)`);
  }
}

/** Prepares the run directory. Returns paths and env for Unity. */
async function prepareRun(config, { scenario, unity }, server, dll, source, interactive) {
  const base = baseDir(config, unity);
  if (!fs.existsSync(base) || !fs.existsSync(baseReadyMarker(base)))
    throw new Error(`base project for ${unity} is missing or not ready. run \`node e2e/e2e.mjs base --unity ${unity}\``);

  const runDir = path.join(config.workRoot, "runs", `${scenario.name}@${unity}`);
  rmrf(runDir);
  const projectDir = path.join(runDir, "project");
  const hookDir = path.join(runDir, "hook");
  const appdataDir = path.join(runDir, "appdata");
  fs.mkdirSync(hookDir, { recursive: true });
  fs.mkdirSync(appdataDir, { recursive: true });

  cloneProject(base, projectDir);
  syncDir(HOOK_SRC, path.join(projectDir, HOOK_DEST));
  const served = server.register({ unavailableZips: scenario.unavailableZips });
  try {
    return await prepareRunServed(config, { scenario, unity }, served, dll, source, interactive, { runDir, projectDir, hookDir, appdataDir });
  } catch (e) {
    served.unregister();
    throw e;
  }
}

async function prepareRunServed(config, { scenario, unity }, served, dll, source, interactive, { runDir, projectDir, hookDir, appdataDir }) {
  const repoBase = served.base;
  const vars = { BASE: repoBase, PROJECT: projectDir, APPDATA: appdataDir };
  const overlay = path.join(scenario.dir, "project");
  if (fs.existsSync(overlay)) fs.cpSync(overlay, projectDir, { recursive: true, force: true });
  installFixturePackages(projectDir, scenario);
  addUpmDependencies(projectDir, substitute(scenario.upmDependencies, vars));
  const vcc = path.join(scenario.dir, "vcc");
  if (fs.existsSync(vcc)) {
    const vccDest = path.join(appdataDir, "VRChatCreatorCompanion");
    fs.cpSync(vcc, vccDest, { recursive: true });
    // allow {{BASE}} etc. in the string values of json files of the vcc overlay (e.g. userRepos urls).
    // substituted after parsing, so values containing \\ or " (Windows paths) stay valid json
    for (const rel of listFiles(vccDest).filter((f) => f.endsWith(".json"))) {
      const p = path.join(vccDest, rel);
      let json;
      try {
        json = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
      } catch (e) {
        throw new Error(`${scenario.name}: vcc/${rel} is not valid json: ${e.message}`);
      }
      fs.writeFileSync(p, JSON.stringify(substitute(json, vars), null, 2) + "\n");
    }
  }

  fs.writeFileSync(path.join(hookDir, "answers.json"), JSON.stringify({ answers: answersFor(scenario, unity) }));
  const installerPath = path.join(runDir, "installer.unitypackage");
  fs.writeFileSync(installerPath, buildInstaller(dll, substitute(scenario.installer, vars), source));

  const env = cleanEnv({
    VPAI_E2E_DIR: hookDir,
    VPAI_E2E_APPDATA: appdataDir,
    VPAI_E2E_STABLE_SECONDS: String(scenario.stableSeconds ?? config.stableSeconds),
    VPAI_E2E_START_TIMEOUT_SECONDS: String(config.startTimeoutSeconds),
    VPAI_E2E_INSTALLER: installerPath,
    VPAI_E2E_IMPORT_IDLE_SECONDS: String(config.importIdleSeconds),
    ...(interactive ? { VPAI_E2E_INTERACTIVE: "1" } : {}),
    ...(scenario.requireLoadedModules.length ? { VPAI_E2E_REQUIRE_MODULES: scenario.requireLoadedModules.join(";") } : {}),
  });

  // setup commands (vrc-get etc.) get the isolated data folder on macOS / Linux too; Unity does not need it
  // (the hook redirects VPAI) and is not given it.
  // On Windows tools find LocalApplicationData through the shell API, so they would change the user's real VCC settings.
  if (scenario.setup.length && process.platform === "win32")
    throw new Error(`${scenario.name}: setup commands cannot be isolated from the real VCC settings on Windows`);
  const setupEnv = { ...env, XDG_DATA_HOME: appdataDir };
  for (const command of scenario.setup) {
    const [cmd, ...args] = substitute(command, vars);
    const spawnInfo = setupSpawn(cmd, args, setupEnv);
    const label = `${scenario.name}@${unity} setup`;
    const r = await runProcess(spawnInfo.file, spawnInfo.args, {
      cwd: projectDir, env: setupEnv, stdio: "inherit", timeoutSec: config.setupTimeoutSec, label,
      windowsVerbatimArguments: spawnInfo.windowsVerbatimArguments,
    });
    const shown = JSON.stringify([cmd, ...args]);
    if (r.error) throw new Error(`setup command could not start: ${shown}: ${r.error.message}`);
    if (r.timedOut) throw new Error(`setup command timed out after ${config.setupTimeoutSec}s: ${shown}`);
    if (r.code !== 0) throw new Error(`setup command failed (exit ${r.code ?? r.signal}): ${shown}`);
  }

  return {
    runDir, projectDir, hookDir, appdataDir, installerPath, env, repoBase,
    logPath: path.join(runDir, "Editor.log"),
    finishServing: () => {
      if (!served.unregister()) return; // already done
      fs.writeFileSync(path.join(runDir, "requests.log"), served.requests.join("\n") + "\n");
    },
  };
}

function addUpmDependencies(projectDir, dependencies) {
  if (!Object.keys(dependencies).length) return;
  const manifestPath = path.join(projectDir, "Packages", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.dependencies = { ...manifest.dependencies, ...dependencies };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}

/**
 * Installs scenario.installed fixture packages into Packages/ before the run.
 * Entries: "<name>@<version>" (listed in vpm-manifest dependencies and locked), or
 * { "package": "<name>@<version>", "manifest": "dependency" | "locked" | "none" }.
 */
function installFixturePackages(projectDir, scenario) {
  if (!scenario.installed.length) return;
  const manifestPath = path.join(projectDir, "Packages", "vpm-manifest.json");
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
  manifest.dependencies ??= {};
  manifest.locked ??= {};
  for (const entry of scenario.installed) {
    const { package: key, manifest: mode = "dependency" } = typeof entry === "string" ? { package: entry } : entry;
    const src = findFixturePackage(FIXTURE_ROOT, key);
    if (!src) throw new Error(`${scenario.name}: installed package ${key} not found in e2e/repo/*/packages`);
    const pj = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
    const dest = path.join(projectDir, "Packages", pj.name);
    rmrf(dest);
    fs.cpSync(src, dest, { recursive: true });
    if (mode === "dependency") manifest.dependencies[pj.name] = { version: pj.version };
    if (mode === "dependency" || mode === "locked") manifest.locked[pj.name] = { version: pj.version, dependencies: pj.vpmDependencies ?? {} };
    if (!["dependency", "locked", "none"].includes(mode)) throw new Error(`${scenario.name}: unknown manifest mode ${mode}`);
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}

function snapshotOf(config, job, run) {
  const normalize = createNormalizer([
    [run.projectDir, "<PROJECT>"],
    [run.appdataDir, "<APPDATA>"],
    [run.runDir, "<RUN>"],
    [run.repoBase, "<BASE>"],
    [encodeURIComponent(run.repoBase), "<BASE>"], // in the query of links
    [os.homedir(), "<HOME>"],
  ]);
  return makeSnapshot({
    scenario: job.scenario.name,
    unity: job.unity,
    projectDir: run.projectDir,
    hookDir: run.hookDir,
    appdataDir: run.appdataDir,
    logPath: run.logPath,
    logPatterns: config.logPatterns,
    checkPaths: job.scenario.checkPaths,
    fixtureRoot: FIXTURE_ROOT,
    normalize,
  });
}

/** Hashes the files under dir, skipping relative paths for which skip(rel) is true. */
function hashDir(dir, skip = () => false) {
  if (!fs.existsSync(dir)) return "";
  const lines = [];
  for (const rel of listFiles(dir)) {
    if (skip(rel)) continue;
    lines.push(`${rel}:${sha256(fs.readFileSync(path.join(dir, rel)))}`);
  }
  return sha256(Buffer.from(lines.join("\n")));
}

/**
 * Hashes the inputs that define what the expected result is: the scenario, the fixture repositories and
 * the Unity version. The VPAI source and the hook are deliberately not included: they are what is being
 * tested, and a reviewed snapshot stays a valid expectation (the next run shows DIFF if the code disagrees).
 * Call this BEFORE reading or preparing anything for a run; an edit made after that point then makes
 * approve refuse instead of accepting a result produced from older inputs. Returns job => fingerprint.
 */
function inputsFingerprint() {
  const shared = `repo:${hashDir(path.join(E2E_ROOT, "repo"))}`;
  const scenarios = new Map();
  if (fs.existsSync(SCENARIOS_DIR)) {
    for (const ent of fs.readdirSync(SCENARIOS_DIR, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      scenarios.set(ent.name, hashDir(path.join(SCENARIOS_DIR, ent.name), (rel) => rel.startsWith("snapshots/")));
    }
  }
  return (job) => sha256(Buffer.from(`${job.unity}\n${scenarios.get(job.scenario.name) ?? ""}\n${shared}`));
}

/** Records how the run ended, for `approve`. */
function writeRunStatus(run, status, approvable, fingerprint, source) {
  const data = { status, approvable, fingerprint, source, finishedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(run.runDir, "run-status.json"), JSON.stringify(data, null, 2));
}

/** Compares the snapshot. Returns {status, diff} */
function compareSnapshot(job, run, snapshot, approve) {
  const actualPath = path.join(run.runDir, "snapshot.txt");
  fs.writeFileSync(actualPath, snapshot);
  const expectedPath = path.join(job.scenario.dir, "snapshots", `${job.unity}.txt`);
  const exists = fs.existsSync(expectedPath);
  if (exists && fs.readFileSync(expectedPath, "utf8") === snapshot) return { status: "PASS" };
  if (approve) {
    const diff = exists ? diffText(expectedPath, actualPath) : undefined; // before overwriting
    fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
    fs.writeFileSync(expectedPath, snapshot);
    return { status: exists ? "APPROVED" : "ADDED", diff };
  }
  if (!exists) return { status: "NEW", detail: `no snapshot yet; review ${actualPath} and run \`approve ${job.scenario.name} --unity ${job.unity}\`` };
  return { status: "DIFF", diff: diffText(expectedPath, actualPath) };
}

async function runJob(config, opts, job, server, dll, source, fingerprint) {
  const label = `${job.scenario.name}@${job.unity}`;
  const skip = platformSkipReason(job.scenario);
  if (skip) return { label, status: "SKIP", detail: skip };
  let run;
  try {
    const exe = unityExecutable(config, job.unity);
    run = await prepareRun(config, job, server, dll, source, false);
    console.log(`[${label}] running...`);
    const args = [...config.batchArgs, "-projectPath", run.projectDir, "-logFile", run.logPath, ...config.extraArgs];
    const r = await runUnity(exe, args, { env: run.env, timeoutSec: opts.timeout ?? config.timeoutSec, label });
    run.finishServing();
    const resultPath = path.join(run.hookDir, "result.json");
    const result = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, "utf8")) : null;
    const base = { label, runDir: run.runDir, seconds: r.seconds };

    if (r.error) return { ...base, status: "ERROR", detail: `failed to start Unity: ${r.error.message}` };
    const snapshot = snapshotOf(config, job, run);
    const snapshotPath = path.join(run.runDir, "snapshot.txt");
    // on failures, write the snapshot anyway (dialogs seen so far etc.) but never approve it
    const failed = (status, detail) => {
      fs.writeFileSync(snapshotPath, snapshot);
      writeRunStatus(run, status, false, fingerprint, source);
      return { ...base, status, detail: `${detail}; snapshot so far: ${snapshotPath}` };
    };
    if (r.timedOut) return failed("TIMEOUT", `see ${run.logPath}`);
    if (!result) return failed("CRASH", `Unity exited (code ${r.code}) without result.json; see ${run.logPath}`);
    if (result.status !== job.scenario.expectStatus)
      return failed("FAIL", `status ${result.status} (expected ${job.scenario.expectStatus}) ${result.detail ?? ""}`.trim());
    if (result.compileFailed) base.note = "script compilation failed (see log section)";

    const cmp = compareSnapshot(job, run, snapshot, opts.approve && !source.external);
    writeRunStatus(run, cmp.status, !source.external, fingerprint, source);
    return { ...base, ...cmp };
  } catch (e) {
    run?.finishServing();
    return { label, status: "ERROR", detail: e.message };
  }
}

async function cmdRun(config, opts) {
  requireHook();
  const fingerprintOf = inputsFingerprint(); // before anything is read
  const jobs = selectJobs(config, opts);
  const source = vpaiSource(opts);
  if (source.external && opts.approve) throw new Error("--approve cannot be used with --source: results built from another checkout are never approved");
  const dll = buildVpaiDll(opts.build, source);
  const server = await startRepoServer(FIXTURE_ROOT, config.repoPort);
  console.log(`fixture repositories at ${server.base} (${server.repos.join(", ") || "none"})`);
  let results;
  try {
    results = await pool(jobs, opts.jobs ?? config.jobs, (job) => runJob(config, opts, job, server, dll, source, fingerprintOf(job)));
  } finally {
    await server.close();
  }

  console.log("");
  for (const r of results) {
    if (r.diff) console.log(`===== ${r.label} =====\n${r.diff}`);
  }
  const width = Math.max(...results.map((r) => r.label.length));
  console.log(`\nresults (VPAI: ${describeSource(source)}${source.external ? ", from --source: not approvable" : ""}):`);
  for (const r of results) {
    const time = r.seconds != null ? ` ${r.seconds.toFixed(0)}s` : "";
    const extra = [r.detail, r.note].filter(Boolean).join("; ");
    console.log(`  ${r.status.padEnd(8)} ${r.label.padEnd(width)}${time}${extra ? `  ${extra}` : ""}`);
  }
  const ok = results.every((r) => ["PASS", "APPROVED", "ADDED", "SKIP"].includes(r.status));
  process.exitCode = ok ? 0 : 1;
}

async function cmdOpen(config, opts) {
  requireHook();
  if (opts.positional.length !== 1) throw new Error("usage: open <scenario> [--unity <ver>]");
  const fingerprintOf = inputsFingerprint(); // before anything is read
  const [job, ...others] = selectJobs(config, { ...opts, positional: [opts.positional[0]] });
  if (others.length) console.log(`(multiple Unity versions; opening ${job.unity}. use --unity to choose)`);
  const skip = platformSkipReason(job.scenario);
  if (skip) throw new Error(`${job.scenario.name} is ${skip}`);
  const source = vpaiSource(opts);
  if (source.external && opts.approve) throw new Error("--approve cannot be used with --source");
  const dll = buildVpaiDll(opts.build, source);
  const server = await startRepoServer(FIXTURE_ROOT, config.repoPort);
  try {
    const run = await prepareRun(config, job, server, dll, source, true);
    console.log(`opening ${run.projectDir} with Unity ${job.unity}. close Unity when you are done.`);
    const args = ["-projectPath", run.projectDir, "-logFile", run.logPath, ...config.extraArgs];
    const r = await runUnity(unityExecutable(config, job.unity), args, { env: run.env, label: job.scenario.name });
    run.finishServing();

    // the GUI run is only a candidate for approval when Unity ended normally and the installer ran to the end
    const problems = [];
    if (r.error) problems.push(`failed to start Unity: ${r.error.message}`);
    else if (r.code !== 0) problems.push(`Unity exited abnormally (${r.code != null ? `code ${r.code}` : r.signal})`);
    if (!fs.existsSync(path.join(run.hookDir, "started"))) problems.push("the installer did not run");
    if (fs.existsSync(path.join(run.projectDir, INSTALLER_FOLDER))) problems.push("installer files are still in the project (not finished)");
    const approvable = !source.external && problems.length === 0;

    const cmp = compareSnapshot(job, run, snapshotOf(config, job, run), opts.approve && approvable);
    const status = problems.length ? "INCOMPLETE" : cmp.status;
    writeRunStatus(run, status, approvable, fingerprintOf(job), source);
    console.log(`VPAI: ${describeSource(source)}`);
    if (cmp.diff) console.log(cmp.diff);
    if (problems.length) console.log(`INCOMPLETE (not approvable): ${problems.join("; ")}`);
    console.log(`${cmp.status}${cmp.detail ? `: ${cmp.detail}` : ""} (snapshot: ${path.join(run.runDir, "snapshot.txt")})`);
    if (problems.length) process.exitCode = 1;
  } finally {
    await server.close();
  }
}

/** Approves snapshot.txt of the last run of each selected scenario, without running Unity. */
function cmdApprove(config, opts) {
  const fingerprintOf = inputsFingerprint();
  const results = [];
  for (const job of selectJobs(config, opts)) {
    const label = `${job.scenario.name}@${job.unity}`;
    const runDir = path.join(config.workRoot, "runs", label);
    const actualPath = path.join(runDir, "snapshot.txt");
    const statusPath = path.join(runDir, "run-status.json");
    const skip = (status, detail) => results.push({ label, status, detail });
    const platform = platformSkipReason(job.scenario);
    if (platform) {
      skip("SKIP", platform);
      continue;
    }
    if (!fs.existsSync(actualPath)) {
      skip("NOT-RUN", "no run yet");
      continue;
    }
    const runStatus = fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, "utf8")) : null;
    if (!runStatus) {
      skip("REFUSED", "run status unknown (run by an older runner); run it again");
      continue;
    }
    if (runStatus.source?.external) {
      skip("REFUSED", `last run was built from --source ${describeSource(runStatus.source)}`);
      continue;
    }
    if (!runStatus.approvable) {
      skip("REFUSED", `last run ended with ${runStatus.status}`);
      continue;
    }
    if (runStatus.fingerprint !== fingerprintOf(job)) {
      skip("REFUSED", "the scenario or fixture repositories changed after the run started; run it again");
      continue;
    }
    const snapshot = fs.readFileSync(actualPath, "utf8");
    const expectedPath = path.join(job.scenario.dir, "snapshots", `${job.unity}.txt`);
    const exists = fs.existsSync(expectedPath);
    if (exists && fs.readFileSync(expectedPath, "utf8") === snapshot) {
      skip("UNCHANGED", "");
      continue;
    }
    const diff = exists ? diffText(expectedPath, actualPath) : undefined;
    fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
    fs.writeFileSync(expectedPath, snapshot);
    results.push({ label, status: exists ? "APPROVED" : "ADDED", detail: `run at ${runStatus.finishedAt}`, diff });
  }

  for (const r of results) if (r.diff) console.log(`===== ${r.label} =====\n${r.diff}`);
  const width = Math.max(...results.map((r) => r.label.length));
  for (const r of results) console.log(`  ${r.status.padEnd(9)} ${r.label.padEnd(width)}${r.detail ? `  ${r.detail}` : ""}`);
  process.exitCode = results.some((r) => r.status === "REFUSED") ? 1 : 0;
}

async function cmdServe(config) {
  const server = await startRepoServer(path.join(E2E_ROOT, "repo"), config.repoPort || 18123, { log: console.log });
  for (const name of server.repos) console.log(`${server.base}/${name}/vpm.json`);
  console.log("Ctrl+C to stop");
}

// ---------------------------------------------------------------- main

const [command, ...rest] = process.argv.slice(2);
killChildrenOnInterrupt();
try {
  const config = loadConfig();
  const opts = parseArgs(command === "setup-hook" ? [] : rest);
  switch (command) {
    case "setup-hook": cmdSetupHook(); break;
    case "base": await cmdBase(config, opts); break;
    case "run": await cmdRun(config, opts); break;
    case "open": await cmdOpen(config, opts); break;
    case "approve": cmdApprove(config, opts); break;
    case "serve": await cmdServe(config); break;
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 13).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
      process.exitCode = command ? 1 : 0;
  }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
}
