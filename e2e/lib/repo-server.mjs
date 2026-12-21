// Serves fixture VPM repositories from e2e/repo/<repo>/.
//
//   e2e/repo/<repo>/repo.json                       { "name", "id", "author" }
//   e2e/repo/<repo>/packages/<name>@<version>/...   package contents (package.json at the root)
//
// GET [/r/<run>]/<repo>/vpm.json                 generated repository json
// GET [/r/<run>]/<repo>/zips/<name>@<version>.zip package zip (generated, deterministic)
//
// Each run gets its own base url (/r/<run>), so per-run behavior (e.g. a zip that returns 404) does not
// leak into other runs served at the same time.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { sha256, zipDirectory } from "./archive.mjs";

/** Finds the fixture package folder for "<name>@<version>" in any repository. */
export function findFixturePackage(root, key) {
  if (!fs.existsSync(root)) return null;
  for (const repo of fs.readdirSync(root, { withFileTypes: true })) {
    if (!repo.isDirectory()) continue;
    const dir = path.join(root, repo.name, "packages", key);
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  return null;
}

function loadRepos(root) {
  const repos = new Map();
  if (!fs.existsSync(root)) return repos;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    const repoJsonPath = path.join(dir, "repo.json");
    if (!fs.existsSync(repoJsonPath)) continue;
    const info = JSON.parse(fs.readFileSync(repoJsonPath, "utf8"));
    const zips = new Map();
    const versions = [];
    const packagesDir = path.join(dir, "packages");
    if (fs.existsSync(packagesDir)) {
      for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        const pkgDir = path.join(packagesDir, pkg.name);
        const packageJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
        const key = `${packageJson.name}@${packageJson.version}`;
        if (pkg.name !== key) throw new Error(`${pkgDir}: directory name must be ${key}`);
        const zip = zipDirectory(pkgDir);
        zips.set(`${key}.zip`, zip);
        versions.push({ packageJson, key, zipSHA256: sha256(zip) });
      }
    }
    repos.set(ent.name, { info, versions, zips });
  }
  return repos;
}

function vpmJson(repoName, repo, base) {
  const packages = {};
  for (const { packageJson, key, zipSHA256 } of repo.versions) {
    packages[packageJson.name] ??= { versions: {} };
    packages[packageJson.name].versions[packageJson.version] = {
      ...packageJson,
      url: `${base}/${repoName}/zips/${key}.zip`,
      zipSHA256,
    };
  }
  return {
    name: repo.info.name ?? repoName,
    id: repo.info.id ?? `com.anatawa12.vpai-e2e.${repoName}`,
    author: repo.info.author ?? "VPAI E2E",
    url: `${base}/${repoName}/vpm.json`,
    packages,
  };
}

/**
 * Starts the server. Resolves to {base, repos, register, close}.
 * register({unavailableZips}) returns {base, requests, unregister} for one run;
 * unavailableZips is a list of "<name>@<version>" whose zip returns 404 for that run.
 */
export function startRepoServer(root, port = 0, { log = () => {} } = {}) {
  const repos = loadRepos(root);
  const runs = new Map();
  let base = "";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let parts = url.pathname.split("/").filter(Boolean);
    let run = null;
    let runBase = base;
    if (parts[0] === "r") {
      run = runs.get(parts[1]);
      runBase = `${base}/r/${parts[1]}`;
      parts = parts.slice(2);
    }
    const [repoName, ...rest] = parts;
    const repo = repos.get(repoName);
    const send = (status, type, body) => {
      log(`${status} ${req.method} ${url.pathname}`);
      run?.requests.push(`${status} ${["", ...parts].join("/")}`);
      res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (url.pathname.startsWith("/r/") && !run) return send(404, "text/plain", "unknown run");
    if (repo && rest.length === 1 && rest[0] === "vpm.json") {
      return send(200, "application/json", JSON.stringify(vpmJson(repoName, repo, runBase), null, 2));
    }
    if (repo && rest.length === 2 && rest[0] === "zips" && repo.zips.has(rest[1])) {
      if (run?.unavailableZips.has(rest[1].replace(/\.zip$/, ""))) return send(404, "text/plain", "unavailable (scenario)");
      return send(200, "application/zip", repo.zips.get(rest[1]));
    }
    return send(404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`;
      const register = ({ unavailableZips = [] } = {}) => {
        const id = crypto.randomBytes(6).toString("hex");
        const entry = { unavailableZips: new Set(unavailableZips), requests: [] };
        runs.set(id, entry);
        return { base: `${base}/r/${id}`, requests: entry.requests, unregister: () => runs.delete(id) };
      };
      resolve({ base, repos: [...repos.keys()], register, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
