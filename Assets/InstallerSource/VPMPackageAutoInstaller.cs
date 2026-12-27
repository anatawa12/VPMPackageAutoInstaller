/*
 * This is a part of https://github.com/anatawa12/VPMPackageAutoInstaller.
 * 
 * MIT License
 * 
 * Copyright (c) 2022 anatawa12
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading.Tasks;
using Anatawa12.SimpleJson;
using JetBrains.Annotations;
using UnityEditor;
using UnityEngine;

[assembly: InternalsVisibleTo("com.anatawa12.vpm-package-auto-installer.tester")]

namespace Anatawa12.VpmPackageAutoInstaller
{
    [InitializeOnLoad]
    public static class VpmPackageAutoInstaller
    {
        private const string ConfigGuid = "9028b92d14f444e2b8c389be130d573f";

        private static readonly string[] ToBeRemoved =
        {
            ConfigGuid,
            // the dll file
            "93e23fe9bbc86463a9790ebfd1fef5eb",
            // the folder
            "4b344df74d4849e3b2c978b959abd31b",
        };

        static VpmPackageAutoInstaller()
        {
#if UNITY_5_3_OR_NEWER
            Debug.Log("Unity Compilation Env. Skipping. You should see actual run from compiled dll");
#else
            DoAutoInstall();
#endif
        }

        private static async void DoAutoInstall()
        {
            if (IsDevEnv())
            {
                Debug.Log("In dev env. skipping auto install & remove self");
                return;
            }

            await Task.Yield();

            bool installSuccessfull = DoInstall();

            RemoveSelf();

            if (!installSuccessfull)
                AssetDatabase.Refresh();
        }

        internal static bool IsDevEnv()
        {
            BuildTarget target = EditorUserBuildSettings.activeBuildTarget;
            BuildTargetGroup buildTargetGroup = BuildPipeline.GetBuildTargetGroup(target);
            return PlayerSettings.GetScriptingDefineSymbolsForGroup(buildTargetGroup)
                .Contains("VPM_PACKAGE_AUTO_INSTALLER_DEV_ENV");
        }

        private enum Progress
        {
            LoadingConfigJson,
            LoadingVpmManifestJson,
            LoadingGlobalSettingsJson,
            DownloadingRepositories,
            DownloadingNewRepositories,
            ResolvingDependencies,
            Prompting,
            SavingRemoteRepositories,
            DownloadingAndExtractingPackages,
            SavingConfigChanges,
            RefreshingUnityPackageManger,
            Finish
        }

        private static void ShowProgress(string message, Progress progress)
        {
            var ratio = (float)progress / (float)Progress.Finish;
            EditorUtility.DisplayProgressBar("VPAI Installer", message, ratio);
        }


        private static bool IsNoPrompt()
        {
            BuildTarget target = EditorUserBuildSettings.activeBuildTarget;
            BuildTargetGroup buildTargetGroup = BuildPipeline.GetBuildTargetGroup(target);
            return PlayerSettings.GetScriptingDefineSymbolsForGroup(buildTargetGroup)
                .Contains("VPM_PACKAGE_AUTO_INSTALLER_NO_PROMPT");
        }

        public static bool DoInstall()
        {
            EditorUtility.DisplayProgressBar("VPAI Installer", "Starting Installer...", 0.0f);
            try
            {
                return DoInstallImpl().Execute();
            }
            catch (Exception e)
            {
                Debug.LogError(e);
                EditorUtility.DisplayDialog("ERROR", "Error installing packages", "ok");
                return false;
            }
            finally
            {
                EditorUtility.ClearProgressBar();
            }
        }

        private static async SyncedTask<bool> DoInstallImpl()
        {
            ShowProgress("Loading VPAI config...", Progress.LoadingConfigJson);
            var configJson = AssetDatabase.GUIDToAssetPath(ConfigGuid);
            if (string.IsNullOrEmpty(configJson))
            {
                EditorUtility.DisplayDialog("ERROR", "config.json not found. installing package failed.", "ok");
                return false;
            }

            var config =
                new VpaiConfig(new JsonParser(VrcGet.Fs.ReadAllText(configJson, Encoding.UTF8)).Parse(JsonType.Obj));

            var unityVersion = VrcGet.UnityVersion.parse(Application.unityVersion);
            if (unityVersion != null && config.minimumUnity != null)
            {
                var minUnity = new VrcGet.UnityVersion(config.minimumUnity.major, config.minimumUnity.minor, 0,
                    VrcGet.ReleaseType.Alpha, 0);
                if (unityVersion < minUnity)
                {
                    EditorUtility.DisplayDialog("ERROR",
                        MinimumUnityVersionMessage(config.minimumUnity.major, config.minimumUnity.minor), "OK");
                    return false;
                }
            }

            var client = new HttpClient();
            client.DefaultRequestHeaders.Add("User-Agent",
                "VpmPackageAutoInstaller/0.3 (github:anatawa12/VpmPackageAutoInstaller) " +
                "vrc-get/0.1.10 (github:anatawa12/vrc-get, VPAI is based on vrc-get but reimplemented in C#)");
            ShowProgress("Loading Packages/vpm-manifest.json...", Progress.LoadingVpmManifestJson);
            var env = await VrcGet.Environment.load_default(client);
            ShowProgress("Loading settings.json...", Progress.LoadingGlobalSettingsJson);
            var unityProject = await VrcGet.UnityProject.find_unity_project(new VrcGet.Path(Directory.GetCurrentDirectory()));
            ShowProgress("Downloading package information...", Progress.DownloadingRepositories);
            await env.load_package_infos(true);

            ShowProgress("Downloading new repositories...", Progress.DownloadingNewRepositories);
            await Task.WhenAll(config.vpmRepositories.GroupBy(x => x.url).Select(x => x.First())
                .Select(repoUrl => env.AddPendingRepository(repoUrl.url, null, repoUrl.headers)));

            ShowProgress("Resolving dependencies...", Progress.ResolvingDependencies);
            var includePrerelease = config.includePrerelease;

            var unityIncompatibles = new Dictionary<string, VrcGet.VersionRange>();
            VrcGet.PartialUnityVersion min_unity_version = null;
            var dependencies = config.VpmDependencies.SelectMany(kvp =>
            {
                var exact = Version.TryParse(kvp.Value.ToString(), out _);
                var package = env.find_package_by_name(kvp.Key, VrcGet.PackageSelector.range_for_pre(unityProject.unity_version, kvp.Value, includePrerelease));
                if (package == null)
                {
                    var withoutUnity = env.find_package_by_name(kvp.Key, VrcGet.PackageSelector.range_for_pre(null, kvp.Value, includePrerelease));
                    if (withoutUnity == null)
                        throw new Exception($"package not found: {kvp.Key} version {kvp.Value}");
                    unityIncompatibles[kvp.Key] = kvp.Value;
                    return Array.Empty<(VrcGet.PackageInfo, bool)>();
                }
                return new[] { (package.Value, exact) };
            }).ToList();

            if (unityIncompatibles.Count != 0)
            {
                var message = UnityIncompatibleMessage(env, unityIncompatibles, includePrerelease);
                // we found some package requires newer version of unity
                if (!IsNoPrompt())
                    EditorUtility.DisplayDialog("ERROR!", message, "OK");
                Debug.LogError(message);
                return false;
            }

            VrcGet.AddPackageRequest request;
            try
            {
                request = await unityProject.add_package_request(env, dependencies, true, includePrerelease);
            }
            catch (VrcGet.VrcGetException e)
            {
                ShowConflictError(env, config,
                    "Installing package failed due to conflicts:\n" +
                    e.Message + "\n\n" +
                    "Please see console for more details");
                Debug.LogException(e);
                return false;
            }

            // VPAI: VPAI cannot choose versions in detail, so conflicts are errors. Users can use VCC or ALCOM for them.
            if (request.conflicts().Count != 0)
            {
                var message = "Installing package failed due to conflicts:\n" + string.Join("\n",
                    request.conflicts().SelectMany(x => x.Value.Select(source => $"{x.Key} conflicts with {source}")));
                ShowConflictError(env, config, message);
                Debug.LogError(message);
                return false;
            }

            if (request.unity_conflicts().Length != 0)
            {
                var confirmMessage = new StringBuilder("The following packages are incompatible with current unity!\n");
                foreach (var conflict in request.unity_conflicts())
                    confirmMessage.Append("- ").Append(conflict).Append("\n");
                confirmMessage.Append("\nPlease change unity version before installing packages!");
                var message = confirmMessage.ToString();
                // we found some package requires newer version of unity
                if (!IsNoPrompt())
                    EditorUtility.DisplayDialog("ERROR!", message, "OK");
                Debug.LogError(message);
                return false;
            }

            if (request.locked().Count == 0)
            {
                if (!IsNoPrompt() && !config.silentIfInstalled)
                    EditorUtility.DisplayDialog("Nothing TO DO!", "All Packages are Installed!", "OK");
                return false;
            }

            ShowProgress("Prompting to user...", Progress.Prompting);
            if (!IsNoPrompt())
            {
                var confirmMessage = new StringBuilder("You're installing the following packages:");

                foreach (var (name, version) in 
                         request.locked().Select(x => (Name: x.name(), Version: x.version()))
                             .Concat(request.dependencies().Select(x => (Name: x.name, Version: x.dep.version.as_single_version())))
                             .Distinct())
                    confirmMessage.Append('\n').Append(name).Append(" version ").Append(version);

                if (env.PendingRepositories.Count != 0)
                {
                    confirmMessage.Append("\n\nThis will add following repositories:");
                    foreach (var (_, url) in env.PendingRepositories)
                        // ReSharper disable once PossibleNullReferenceException
                        confirmMessage.Append('\n').Append(url);
                }

                if (request.legacy_folders().Count != 0 || request.legacy_files().Count != 0)
                {
                    confirmMessage.Append("\n\nYou're also deleting the following files/folders:");
                    foreach (var path in request.legacy_folders().Concat(request.legacy_files()))
                        confirmMessage.Append('\n').Append(path);
                }

                if (request.legacy_packages().Count != 0)
                {
                    confirmMessage.Append("\n\nYou're also deleting the following legacy Packages:");
                    foreach (var name in request.legacy_packages())
                        confirmMessage.Append("\n- ").Append(name);
                }

                if (!EditorUtility.DisplayDialog("Confirm", confirmMessage.ToString(), "Install", "Cancel"))
                    return false;
            }

            // user confirm got. now, edit settings

            ShowProgress("Saving remote repositories...", Progress.SavingRemoteRepositories);
            await env.SavePendingRepositories();

            ShowProgress("Downloading & Extracting packages...", Progress.DownloadingAndExtractingPackages);

            await unityProject.do_add_package_request(env, request);

            ShowProgress("Saving config changes...", Progress.SavingConfigChanges);
            await env.save();

            ShowProgress("Refreshing Unity Package Manager...", Progress.RefreshingUnityPackageManger);
            ResolveUnityPackageManger();

            ShowProgress("Almost done!", Progress.Finish);
            return true;
        }

        // VPAI cannot resolve conflicts, but users can with VCC or ALCOM once they have the repositories.
        // The repositories are added through vcc: links since VCC doesn't find ones written to settings.json.
        private static void ShowConflictError(VrcGet.Environment env, VpaiConfig config, string message)
        {
            if (IsNoPrompt()) return;

            var repositories = config.vpmRepositories.GroupBy(x => x.url).Select(x => x.First())
                .Where(repository => env.PendingRepositories.Any(x => x.url == repository.url))
                .ToList();

            if (repositories.Count == 0)
            {
                EditorUtility.DisplayDialog("ERROR!", message, "OK");
                return;
            }

            var addMessage = new StringBuilder(message);
            addMessage.Append("\n\nThis installer cannot resolve conflicts. Please install the packages with VCC or ALCOM.\n" +
                              "Click \"Open VCC/ALCOM\" to add the following repositories to VCC or ALCOM:");
            foreach (var repository in repositories)
                addMessage.Append('\n').Append(repository.url);

            if (!EditorUtility.DisplayDialog("ERROR!", addMessage.ToString(), "Open VCC/ALCOM", "Close"))
                return;

            foreach (var repository in repositories)
                Application.OpenURL(AddRepositoryUrl(repository));
        }

        private static string AddRepositoryUrl(VpaiRepository repository)
        {
            var url = new StringBuilder("vcc://vpm/addRepo?url=").Append(Uri.EscapeDataString(repository.url));
            foreach (var header in repository.headers)
                url.Append("&headers[]=").Append(Uri.EscapeDataString(header.Key + ":" + header.Value));
            return url.ToString();
        }

        private static string UnityIncompatibleMessage(VrcGet.Environment env,
            Dictionary<string, VrcGet.VersionRange> unityIncompatibles, bool includePrerelease)
        {
            // VRCSDK has both upper and lower limit. it might hit upper limit
            var currentUnity = VrcGet.UnityVersion.parse(Application.unityVersion);
            var sdkUnityVersions = new[]
                {
                    "com.vrchat.avatars", "com.vrchat.worlds", "com.vrchat.base", "com.vrchat.core.vpm-resolver"
                }
                .Where(unityIncompatibles.ContainsKey)
                .SelectMany(package => UnityVersionsForPackage(package, unityIncompatibles[package]))
                .Select(x => (x.major, x.minor))
                .Distinct()
                .OrderBy(x => x)
                .ToList();
            if (currentUnity != null && sdkUnityVersions.Count != 0 && sdkUnityVersions.All(x =>
                    x.major < currentUnity.major() || x.major == currentUnity.major() && x.minor < currentUnity.minor()))
            {
                var sdkUnity = string.Join(" or ", sdkUnityVersions.Select(x => $"{x.major}.{x.minor}"));
                return $"You're installing tools that require VRCSDK for Unity {sdkUnity} " +
                       $"but you're using Unity {currentUnity.major()}.{currentUnity.minor()}!\n" +
                       $"Please use Unity {sdkUnity} or wait for tool updates!";
            }

            // otherwise, Upgrade Unity is required.
            var minimumVersion = unityIncompatibles
                .Select(p => MinimumUnityVersionForPackage(p.Key, p.Value))
                .Max();

            if (minimumVersion == null)
                return $"You're installing packages that are not compatible with Unity {Application.unityVersion}!";

            return MinimumUnityVersionMessage(minimumVersion.major, minimumVersion.minor);

            VrcGet.PartialUnityVersion MinimumUnityVersionForPackage(string package, VrcGet.VersionRange range) =>
                UnityVersionsForPackage(package, range).Min();

            IEnumerable<VrcGet.PartialUnityVersion> UnityVersionsForPackage(string package, VrcGet.VersionRange range) =>
                env.find_packages(package)
                    .Where(x => range.match_pre(x.version(), includePrerelease))
                    .Where(x => x.unity() != null)
                    .Select(x => x.unity());
        }

        private static string MinimumUnityVersionMessage(ushort major, byte minor) =>
            $"You're installing packages requires unity {major}.{minor} or later! \n" +
            $"Please upgrade your unity to {major}.{minor} or later!";

        internal static void ResolveUnityPackageManger()
        {
            var method = typeof(UnityEditor.PackageManager.Client).GetMethod(
                name: "Resolve",
                bindingAttr: System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic |
                             System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.DeclaredOnly,
                binder: null,
                types: Type.EmptyTypes,
                modifiers: null);
            if (method != null)
                method.Invoke(null, null);
        }

        public static void RemoveSelf()
        {
            foreach (var remove in ToBeRemoved)
            {
                RemoveFileAsset(remove);
            }

            BurstPatch.UpdateBurstAssemblyFolders();
        }

        private static void RemoveFileAsset(string guid)
        {
            var path = AssetDatabase.GUIDToAssetPath(guid);
            if (VrcGet.Fs.FileExists(path))
            {
                SetDirty(path);
                try
                {
                    VrcGet.Fs.DeleteFile(path);
                    VrcGet.Fs.DeleteFile(path + ".meta");
                }
                catch (IOException e)
                {
                    Debug.LogError($"error removing installer: {e}");
                }
            }
            else if (VrcGet.Fs.DirectoryExists(path))
            {
                SetDirty(path);
                try
                {
                    VrcGet.Fs.DeleteDirectory(path);
                    VrcGet.Fs.DeleteFile(path + ".meta");
                }
                catch (IOException e)
                {
                    Debug.LogError($"error removing installer: {e}");
                }
            }
        }

        private static void SetDirty(string path)
        {
            var asset = AssetDatabase.LoadAssetAtPath<UnityEngine.Object>(path);
            if (asset != null) EditorUtility.SetDirty(asset);
        }
    }

    static class Extensions
    {
        public static void Deconstruct<TKey, TValue>(this KeyValuePair<TKey, TValue> self, out TKey key,
            out TValue value) => (key, value) = (self.Key, self.Value);
    }

    sealed class VpaiConfig
    {
        [NotNull] public readonly VpaiRepository[] vpmRepositories;
        public readonly bool includePrerelease;
        public readonly bool silentIfInstalled;
        public readonly VrcGet.PartialUnityVersion minimumUnity;
        [NotNull] public readonly Dictionary<string, VrcGet.VersionRange> VpmDependencies;

        public VpaiConfig(JsonObj json)
        {
            vpmRepositories = json.Get("vpmRepositories", JsonType.List, true)?.Select(v => new VpaiRepository(v))?.ToArray() ?? Array.Empty<VpaiRepository>();
            includePrerelease = json.Get("includePrerelease", JsonType.Bool, true);
            silentIfInstalled = json.Get("silentIfInstalled", JsonType.Bool, true);
            VpmDependencies = json.Get("vpmDependencies", JsonType.Obj, true)
                                  ?.ToDictionary(x => x.Item1, x => VrcGet.VersionRange.Parse((string)x.Item2))
                              ?? new Dictionary<string, VrcGet.VersionRange>();
            var unityVersion = json.Get("minimumUnity", JsonType.String, true);
            minimumUnity = unityVersion != null
                ? VrcGet.PartialUnityVersion.parse(unityVersion) ?? throw new Exception("invalid minimumUnity")
                : null;
        }
    }

    sealed class VpaiRepository
    {
        public readonly string url;
        public readonly Dictionary<string, string> headers;

        public VpaiRepository(object obj)
        {
            if (obj is string s)
            {
                url = s;
                headers = new Dictionary<string, string>();
            }
            else if (obj is JsonObj json)
            {
                url = json.Get("url", JsonType.String);
                headers = json.Get("headers", JsonType.Obj, true)
                              ?.ToDictionary(x => x.Item1, x => (string)x.Item2)
                          ?? new Dictionary<string, string>();
            }
        }
    }
}
