# VPAI E2E runner

Runs the real installer in real Unity editors, scenario by scenario, and compares the resulting
state (dialogs, `vpm-manifest.json`, installed packages, leftover installer files, VCC `settings.json`,
errors in the log) with approved snapshots.

Requires Node.js 22+, the .NET SDK, git (for diffs), and Unity editors that can run in batch mode.

## Setup

```sh
git submodule update --init
cp e2e/e2e.config.example.json e2e/e2e.config.json   # edit Unity versions / paths
node e2e/e2e.mjs setup-hook                           # downloads Harmony, writes hook/Anatawa12.VpaiE2E.Harmony.dll
node e2e/e2e.mjs base                                 # creates a base project per Unity version (slow, once)
```

Unity editors are found in Unity Hub's default install folder:

| OS      | path                                                            |
| ------- | --------------------------------------------------------------- |
| macOS   | `/Applications/Unity/Hub/Editor/<version>/Unity.app/Contents/MacOS/Unity` |
| Windows | `C:\Program Files\Unity\Hub\Editor\<version>\Editor\Unity.exe`         |
| Linux   | `~/Unity/Hub/Editor/<version>/Editor/Unity`                     |

If an editor is installed somewhere else (another Hub install location, or installed without Hub),
add it to `editors` in `e2e/e2e.config.json`, pointing at the executable itself:

```json
{
  "editors": {
    "2019.4.31f1": "D:/Unity/2019.4.31f1/Editor/Unity.exe",
    "2022.3.22f1": "~/Applications/Unity/2022.3.22f1/Unity.app/Contents/MacOS/Unity"
  }
}
```

`base` creates `e2e/.work/base/<version>` (or copies `baseTemplates[version]`, e.g. a VCC project template),
copies `hook/` into `Assets/VpaiE2EHook` and opens it once so that `Library` is warm.
Re-run `base` after changing the hook. `--recreate` starts over.

## Running

```sh
node e2e/e2e.mjs run                    # all scenarios × their Unity versions
node e2e/e2e.mjs run 'upgrade-*' -j 3   # glob filter, 3 Unity instances in parallel
node e2e/e2e.mjs approve 'upgrade-*'    # accept the reviewed results of the last runs (does not run Unity)
node e2e/e2e.mjs run --approve          # run and accept the results without reviewing them first
node e2e/e2e.mjs open confirm-cancel    # same preparation, but in the GUI: you click the dialogs
node e2e/e2e.mjs run --source ../vpai-pr87   # installer built from another checkout (see below)
```

Each run:

1. builds the VPAI dll (`--no-build` to skip) and a `.unitypackage` with the scenario's `config.json`
2. clones the base project into `e2e/.work/runs/<scenario>@<version>/project` (copy-on-write where the filesystem supports it)
3. applies the scenario overlay, `installed` packages and setup commands
4. starts Unity with `-batchmode`
5. the hook imports `installer.unitypackage` once the editor has been idle for `importIdleSeconds`, answers dialogs
   from `scenario.json`, waits until the installer removed itself and the editor is idle, then exits Unity
6. writes `snapshot.txt` and compares it with `scenarios/<name>/snapshots/<version>.txt`

`approve` takes `.work/runs/<scenario>@<version>/snapshot.txt` as it is, so what you reviewed is exactly
what gets approved. It refuses runs that failed, and runs whose scenario (`scenario.json`, `project/`, `vcc/`) or fixture
repositories (`repo/`) changed after the run started, since those define what the expected result is.
Changes to VPAI or the hook do not block approval: they are what is tested, and the next run shows DIFF
if they disagree with the approved snapshot. It prints the diff it approved.

Results: `PASS`, `NEW` (no snapshot yet), `DIFF`, `APPROVED`, `FAIL` (hook status other than expected,
e.g. `unexpected-dialog`), `TIMEOUT`, `CRASH`, `ERROR`, `SKIP` (scenario is for another OS). Everything for
a run stays in its run directory (`Editor.log`, `hook/dialogs.jsonl`, `hook/result.json`, `requests.log` of the
fixture server, `run-status.json`, the project).

### Comparing a branch with `--source`

`--source <dir>` builds the installer (dll and metas) from another VPAI checkout, e.g. a worktree of a PR with
submodules (`git worktree add ../vpai-pr87 pr87 && git -C ../vpai-pr87 submodule update --init`).
Scenarios, the hook, fixtures and snapshots still come from this checkout. Runs show and record
(`run-status.json`) the source path and commit, and are never approved (`--approve` is rejected and
`approve` refuses them), so approved snapshots always describe this checkout. To compare master and a PR:

```sh
node e2e/e2e.mjs run 'upgrade-*'                  # on master: review, then
node e2e/e2e.mjs approve 'upgrade-*'
node e2e/e2e.mjs run 'upgrade-*' --source ../vpai-pr87   # DIFF = where the PR behaves differently
```

Each run directory is reused per scenario and Unity version, so the `--source` run replaces the master run's
files in `.work/runs` (the approved snapshots stay).

## Scenarios

```
scenarios/<name>/
  scenario.json
  project/     (optional) copied over the base project, e.g. Packages/vpm-manifest.json and installed packages
  vcc/         (optional) copied into the isolated VRChatCreatorCompanion folder, e.g. settings.json
  snapshots/   approved snapshots, one per Unity version (commit these)
```

```jsonc
{
  "description": "...",
  "unity": ["2022.3.22f1"],            // optional, defaults to defaultUnity in config
  "installer": {                       // config.json of the installer
    "vpmRepositories": ["{{BASE}}/main/vpm.json"],
    "vpmDependencies": { "com.anatawa12.vpai-e2e.a": "^1.1.0" }
  },
  "dialogs": ["ok", "cancel"],         // answers, in order; every dialog needs one
                                       // or per Unity version: { "2019.4.31f1": ["ok"], "*": ["ok", "ok"] }
  "platforms": ["win32"],              // optional, process.platform values; other OSes show SKIP
  "installed": [                       // optional, fixture packages put into Packages/ before the run
    "com.anatawa12.vpai-e2e.a@1.0.0",  //   listed in vpm-manifest dependencies and locked
    { "package": "com.anatawa12.vpai-e2e.b@1.0.0", "manifest": "locked" }  // or "none": folder only
  ],
  "upmDependencies": { "com.example.local": "file:../Local/com.example.local" },  // optional, added to
                                       // the dependencies of Packages/manifest.json
  "unavailableZips": ["com.anatawa12.vpai-e2e.a@1.1.0"],  // optional, listed in vpm.json but the zip is 404
  "requireLoadedModules": ["vpai_e2e_native.dll"],  // optional (Windows): must be loaded at the first dialog,
                                                    // otherwise the run fails with precondition-failed
  "setup": [["vrc-get", "install", "-y", "..."]],  // optional commands, run in the project dir
  "checkPaths": ["Assets/OldFolder"],  // optional, recorded in the snapshot as missing / file / directory (entries)
  "expectStatus": "done",              // optional
  "stableSeconds": 10                  // optional, idle time before the run is considered finished
}
```

`{{BASE}}` (fixture repository server), `{{PROJECT}}` and `{{APPDATA}}` are substituted in `installer`,
`upmDependencies`, `setup` and json files under `vcc/`.

When a dialog appears that has no answer, the run fails with `unexpected-dialog`. Failed runs still write
`snapshot.txt` (never approved), so writing a new scenario is: run it with no answers, read the dialogs in
the snapshot, add answers, run again, review the snapshot, `approve`.

Adding a version of an existing fixture package changes what other scenarios resolve to, so prefer a new
package name per scenario (see `remove-legacy-folder`).

Snapshots list every folder and file of `Packages/com.anatawa12.vpai-e2e.*` (real letter case, empty folders,
folders without `package.json`) with size and SHA-256. `.meta` files that are not in the fixture zip are
generated by Unity with random GUIDs, so only their names are recorded.

## Fixture repositories

`repo/<repo>/repo.json` plus `repo/<repo>/packages/<name>@<version>/` (package contents with `package.json`).
The runner serves them on `127.0.0.1` as `{{BASE}}/<repo>/vpm.json` and generates zips (with folder entries)
and `zipSHA256`. Each run gets its own `{{BASE}}`, so `unavailableZips` only affects that run.
`node e2e/e2e.mjs serve` serves them alone.

The predefined VRChat repositories are still fetched from the internet by VPAI.

### Native DLL fixtures (Windows)

`native-fixture/` has the source and `build.sh` (mingw-w64, reproducible) of `vpai_e2e_native.dll`, a 3 KB x64
DLL that only exports `vpai_e2e_native_version()` (1 or 2). `build.sh` copies it into the
`com.anatawa12.vpai-e2e.native-*` fixture packages, whose `Editor/NativeLoader.cs` calls it on editor start
(and whose dll `.meta` preloads it), so Unity holds the dll while the installer updates the package.
The `native-dll-*` scenarios check with `requireLoadedModules` that it really is loaded.

## The hook

`hook/` is copied into test projects. It does nothing unless `VPAI_E2E_DIR` is set.

- patches `EditorUtility.DisplayDialog` (3/4-argument overloads) to answer and record dialogs
- in batch mode, patches `Application.OpenURL` to record links instead of opening them (the snapshot gets an
  `opened URLs` section when there are any)
- redirects `Environment.GetFolderPath(LocalApplicationData)` to the run's own folder, only for calls from the
  VPAI assembly, so runs never touch your real VCC settings (an environment variable is not enough on Windows)
- in batch mode, writes `result.json` and calls `EditorApplication.Exit` when done

Harmony is the fat 2.4.3 build (MonoMod.Core 1.3.6, which has the macOS arm64 / W^X support) renamed to `Anatawa12.VpaiE2E.Harmony` by `tools/harmony-rename`
(pinned by SHA-256). It is not auto-referenced and only the hook's asmdef references it, so it coexists with
any `0Harmony.dll` that VRCSDK or other packages bring in, even when they are installed during the run.

## Notes

- Interactive `open` records the real answers; the hook does not exit Unity, so close it yourself.
- Setup commands run without a shell, so arguments arrive as written (on Windows, `.cmd` / `.bat` commands go
  through cmd.exe with every argument quoted; `%`, `!` and `"` are rejected there). Each has a timeout
  (`setupTimeoutSec`, default 600) and they can use the fixture server. They get `XDG_DATA_HOME` pointing at
  the run's isolated data folder, which Windows tools ignore, so scenarios with setup commands fail on Windows
  instead of changing the real VCC settings.
- `open` results can be approved only when Unity exited normally and the installer ran to the end
  (otherwise `INCOMPLETE`).
- `base` marks a new project as `<version>.created` when it is complete (otherwise the next `base` starts over)
  and as usable (`<version>.ready`) only after a successful import; runs refuse bases that are not ready.
- Paths in snapshots below `<PROJECT>`, `<APPDATA>`, `<RUN>` and `<HOME>` use `/` on every OS, so one
  approved snapshot works on Windows and macOS. `.gitattributes` keeps e2e files LF (dlls binary) so fixture
  zips and snapshots are identical on every checkout.
- On timeout and on Ctrl+C, Unity is killed with the processes it started (`taskkill /T` on Windows, the process
  group elsewhere). Processes that moved to their own process group survive.
- Projects created by `base` get API compatibility level .NET Framework (4.x) like VRChat projects
  (the hook references a net472 Harmony). Base templates are used as they are.
- Windows: keep `workRoot` short (e.g. `"workRoot": "C:/e2e"`); `Library` paths get long and Unity does not
  like paths over 260 characters.
- File cloning is used on APFS, btrfs, XFS (and ReFS where Node supports it); elsewhere the base project is copied.

## Known issues

- VPAI always downloads VRChat's official and curated repositories from `packages.vrchat.com`; the runner does
  not serve them. Such a download sometimes takes longer than `HttpClient`'s 100-second timeout, mostly on Unity
  2019, and the log then has a `TaskCanceledException`, so the run shows DIFF. Run that scenario again.
- On Windows, starting different Unity versions at the same time (`--unity A --unity B`) made some 2022.3.22f1
  runs exit within seconds with code 199 (`Unsupported protocol version` from the licensing client in
  `Editor.log`). The cause is not known. Run one Unity version at a time.
- On Unity 2019, the `native-dll-*` results depend on the order in which the file system lists files: Mono's
  `Directory.Delete` removes subfolders first and stops at the first file it cannot delete. The snapshots were
  approved on NTFS.
- Files removed from or renamed in `hook/` stay in existing base projects, since syncing only adds and updates
  files. Use `base --recreate` after such a change.
- `.meta` files that only an older version of a fixture package ships are hashed in the snapshot even when Unity
  generated them for the installed version.
- OS files such as `.DS_Store` in fixture package folders go into the fixture zips and the snapshots.
- Prepared answers that are not used are ignored. Only the approved snapshot shows that fewer dialogs appeared.
- Interactive `open` has not been tried on Unity 2019, where `DisplayDialog` is a native method.
