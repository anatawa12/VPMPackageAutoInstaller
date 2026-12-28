// VPAI E2E hook. Copied into the test project by e2e/e2e.mjs; does nothing unless VPAI_E2E_DIR is set.
//
// - patches EditorUtility.DisplayDialog: answers from $VPAI_E2E_DIR/answers.json and records every dialog
//   to $VPAI_E2E_DIR/dialogs.jsonl (in interactive mode the real dialog is shown and only recorded)
// - with VPAI_E2E_REQUIRE_MODULES (Windows), checks at the first dialog that those native modules are loaded
// - in batch mode, waits until the installer has run and removed itself and the editor is idle,
//   then writes $VPAI_E2E_DIR/result.json and exits Unity
//
// Keep this file C# 7.3 compatible (Unity 2019.4).

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using HarmonyLib;
using UnityEditor;
using UnityEngine;

#pragma warning disable 0436 // EditorUtility conflicts with the imported type

namespace Anatawa12.VpaiE2E
{
    [InitializeOnLoad]
    internal static class Hook
    {
        // the EditorUtility at the end of this file hides Unity's
        private static readonly Type UnityEditorUtility = typeof(EditorApplication).Assembly.GetType("UnityEditor.EditorUtility", true);

        private const string InstallerFolder = "Assets/com.anatawa12.vpm-package-auto-installer";
        private const string VpaiAssemblyName = "com.anatawa12.vpm-package-auto-installer";

        private static readonly string Dir = Environment.GetEnvironmentVariable("VPAI_E2E_DIR");
        private static readonly bool Interactive = Environment.GetEnvironmentVariable("VPAI_E2E_INTERACTIVE") == "1";
        private static readonly double StableSeconds = ReadDouble("VPAI_E2E_STABLE_SECONDS", 10);
        private static readonly double StartTimeoutSeconds = ReadDouble("VPAI_E2E_START_TIMEOUT_SECONDS", 600);
        private static readonly string Installer = Environment.GetEnvironmentVariable("VPAI_E2E_INSTALLER");
        private static readonly double ImportIdleSeconds = ReadDouble("VPAI_E2E_IMPORT_IDLE_SECONDS", 3);

        private static readonly Encoding Utf8 = new UTF8Encoding(false);

        private static string DialogsPath { get { return Path.Combine(Dir, "dialogs.jsonl"); } }
        private static string AnswersPath { get { return Path.Combine(Dir, "answers.json"); } }
        private static string OpenedUrlsPath { get { return Path.Combine(Dir, "opened-urls.txt"); } }
        private static string ImportedPath { get { return Path.Combine(Dir, "imported"); } }
        private static string StartedPath { get { return Path.Combine(Dir, "started"); } }
        private static string ResultPath { get { return Path.Combine(Dir, "result.json"); } }

        [ThreadStatic] private static int _depth;
        private static double _idleSince = -1;
        private static double _stableSince = -1;
        private static bool _finished;

        static Hook()
        {
            if (string.IsNullOrEmpty(Dir)) return;
            Debug.Log("[VPAI E2E] hook enabled" + (Interactive ? " (interactive)" : ""));

            try
            {
                PatchDisplayDialog();
            }
            catch (Exception e)
            {
                Finish("hook-patch-failed", e.ToString(), 1);
                return;
            }

            AppDomain.CurrentDomain.AssemblyLoad += (sender, args) =>
            {
                if (IsVpaiAssembly(args.LoadedAssembly)) MarkStarted();
            };
            if (AppDomain.CurrentDomain.GetAssemblies().Any(IsVpaiAssembly)) MarkStarted();

            if (!string.IsNullOrEmpty(Installer) && !File.Exists(ImportedPath)) EditorApplication.update += ImportWhenIdle;
            if (!Interactive) EditorApplication.update += Watch;
        }

        // The installer is imported like a user does: into an editor that has finished loading the project.
        private static void ImportWhenIdle()
        {
            var now = EditorApplication.timeSinceStartup;
            if (EditorApplication.isCompiling || EditorApplication.isUpdating)
            {
                _idleSince = -1;
                return;
            }

            if (_idleSince < 0)
            {
                _idleSince = now;
                return;
            }

            if (now - _idleSince < ImportIdleSeconds) return;

            EditorApplication.update -= ImportWhenIdle;
            File.WriteAllText(ImportedPath, "", Utf8);
            Debug.Log("[VPAI E2E] importing " + Installer);
            AssetDatabase.ImportPackage(Installer, false);
        }

        private static bool IsVpaiAssembly(Assembly assembly)
        {
            try
            {
                return assembly.GetName().Name == VpaiAssemblyName;
            }
            catch
            {
                return false;
            }
        }

        private static void PatchDisplayDialog()
        {
            var harmony = new Harmony("com.anatawa12.vpai-e2e");
            var prefix = new HarmonyMethod(typeof(Hook).GetMethod(nameof(Prefix), BindingFlags.NonPublic | BindingFlags.Static));
            var postfix = new HarmonyMethod(typeof(Hook).GetMethod(nameof(Postfix), BindingFlags.NonPublic | BindingFlags.Static));
            var finalizer = new HarmonyMethod(typeof(Hook).GetMethod(nameof(Finalizer), BindingFlags.NonPublic | BindingFlags.Static));

            // DisplayDialog(title, message, ok) and DisplayDialog(title, message, ok, cancel)
            var targets = UnityEditorUtility.GetMethods(BindingFlags.Public | BindingFlags.Static)
                .Where(m => m.Name == "DisplayDialog" && m.ReturnType == typeof(bool))
                .Where(m =>
                {
                    var ps = m.GetParameters();
                    return (ps.Length == 3 || ps.Length == 4) && ps.All(p => p.ParameterType == typeof(string));
                })
                .ToList();
            if (targets.Count == 0) throw new Exception("EditorUtility.DisplayDialog overloads not found");

            // Unity 2019.4: DisplayDialog is extern, and Harmony emits invalid IL for a method without a body
            var externBody = new HarmonyMethod(typeof(Hook).GetMethod(nameof(CallNativeDisplayDialog), BindingFlags.NonPublic | BindingFlags.Static));
            foreach (var target in targets)
                harmony.Patch(target, prefix: prefix, postfix: postfix, finalizer: finalizer, transpiler: target.GetMethodBody() == null ? externBody : null);
            Debug.Log("[VPAI E2E] patched " + targets.Count + " DisplayDialog overloads");

            // Links are recorded instead of opened: a vcc: link would start the VCC or ALCOM installed on this machine.
            if (!Interactive)
            {
                var openUrl = typeof(Application).GetMethod("OpenURL", new[] { typeof(string) });
                if (openUrl == null) throw new Exception("Application.OpenURL not found");
                harmony.Patch(openUrl,
                    prefix: new HarmonyMethod(typeof(Hook).GetMethod(nameof(OpenUrlPrefix), BindingFlags.NonPublic | BindingFlags.Static)),
                    transpiler: openUrl.GetMethodBody() == null
                        ? new HarmonyMethod(typeof(Hook).GetMethod(nameof(EmptyBody), BindingFlags.NonPublic | BindingFlags.Static))
                        : null);
            }

            // Redirect LocalApplicationData (where VCC settings.json lives) for calls from VPAI only.
            // An environment variable is not enough on Windows, where GetFolderPath ignores %LOCALAPPDATA%.
            if (!string.IsNullOrEmpty(AppData))
            {
                var folderPrefix = new HarmonyMethod(typeof(Hook).GetMethod(nameof(GetFolderPathPrefix), BindingFlags.NonPublic | BindingFlags.Static));
                var folderTargets = typeof(Environment).GetMethods(BindingFlags.Public | BindingFlags.Static)
                    .Where(m => m.Name == "GetFolderPath" && m.ReturnType == typeof(string))
                    .ToList();
                foreach (var target in folderTargets)
                    harmony.Patch(target, prefix: folderPrefix);
                Debug.Log("[VPAI E2E] LocalApplicationData for VPAI is redirected to " + AppData);
            }
        }

        private static bool OpenUrlPrefix(string url)
        {
            File.AppendAllText(OpenedUrlsPath, url + "\n", Utf8);
            return false;
        }

        private static IEnumerable<CodeInstruction> EmptyBody(IEnumerable<CodeInstruction> instructions)
        {
            yield return new CodeInstruction(OpCodes.Ret);
        }

        private static IEnumerable<CodeInstruction> CallNativeDisplayDialog(IEnumerable<CodeInstruction> instructions, MethodBase original)
        {
            yield return new CodeInstruction(OpCodes.Ldarg_0);
            yield return new CodeInstruction(OpCodes.Ldarg_1);
            yield return new CodeInstruction(OpCodes.Ldarg_2);
            yield return original.GetParameters().Length == 4
                ? new CodeInstruction(OpCodes.Ldarg_3)
                : new CodeInstruction(OpCodes.Ldstr, "");
            yield return new CodeInstruction(OpCodes.Call, typeof(EditorUtility).GetMethod(nameof(EditorUtility.DisplayDialog)));
            yield return new CodeInstruction(OpCodes.Ret);
        }

        private static readonly string AppData = Environment.GetEnvironmentVariable("VPAI_E2E_APPDATA");

        private static bool GetFolderPathPrefix(object[] __args, ref string __result)
        {
            if (__args.Length == 0 || !(__args[0] is Environment.SpecialFolder)) return true;
            if ((Environment.SpecialFolder)__args[0] != Environment.SpecialFolder.LocalApplicationData) return true;
            if (!CalledFromVpai()) return true;
            __result = AppData;
            return false;
        }

        private static bool CalledFromVpai()
        {
            foreach (var frame in new System.Diagnostics.StackTrace(false).GetFrames() ?? new System.Diagnostics.StackFrame[0])
            {
                var method = frame.GetMethod();
                var type = method != null ? method.DeclaringType : null;
                if (type != null && IsVpaiAssembly(type.Assembly)) return true;
            }
            return false;
        }

        // When one overload calls another, only the outermost call is answered and recorded.
        private static bool Prefix(object[] __args, ref bool __result, out bool __state)
        {
            _depth++;
            __state = _depth == 1;
            if (!__state) return true;

            MarkStarted();
            if (CountRecordedDialogs() == 0)
            {
                // the first dialog is shown before VPAI changes anything: check the scenario's preconditions
                var precondition = CheckRequiredModules();
                if (precondition != null)
                {
                    var failed = DialogRecord.From(__args);
                    failed.answer = "<error: " + precondition + ">";
                    Append(failed);
                    __state = false; // already recorded; Postfix must not record it again
                    Finish("precondition-failed", precondition, 1);
                    __result = false;
                    return false;
                }
            }
            if (Interactive) return true; // show the real dialog; Postfix records the answer

            var dialog = DialogRecord.From(__args);
            var index = CountRecordedDialogs();
            var answers = LoadAnswers();

            string error = null;
            if (index >= answers.Length)
                error = "dialog #" + (index + 1) + " has no prepared answer";
            else if (answers[index] != "ok" && answers[index] != "cancel")
                error = "answer #" + (index + 1) + " must be \"ok\" or \"cancel\" but was \"" + answers[index] + "\"";
            else if (answers[index] == "cancel" && !dialog.HasCancel)
                error = "answer #" + (index + 1) + " is \"cancel\" but the dialog has no cancel button";

            if (error != null)
            {
                dialog.answer = "<error: " + error + ">";
                Append(dialog);
                __state = false; // already recorded; Postfix must not record it again (Exit may return)
                Finish("unexpected-dialog", error, 1);
                __result = false;
                return false;
            }

            __result = answers[index] == "ok";
            return false;
        }

        private static void Postfix(object[] __args, bool __result, bool __state)
        {
            if (!__state) return;
            var dialog = DialogRecord.From(__args);
            dialog.answer = __result ? "ok" : "cancel";
            Append(dialog);
        }

        // runs even when the original throws, unlike Postfix
        private static Exception Finalizer(Exception __exception)
        {
            _depth--;
            return __exception;
        }

        private static void Watch()
        {
            if (_finished) return;
            var now = EditorApplication.timeSinceStartup;
            var installerPresent = Directory.Exists(InstallerFolder);
            if (installerPresent) MarkStarted();

            if (!File.Exists(StartedPath))
            {
                if (now > StartTimeoutSeconds)
                    Finish("installer-not-started", "installer did not run within " + StartTimeoutSeconds + " seconds", 1);
                return;
            }

            var busy = installerPresent || EditorApplication.isCompiling || EditorApplication.isUpdating;
            if (busy)
            {
                _stableSince = -1;
                return;
            }

            if (_stableSince < 0)
            {
                _stableSince = now;
                return;
            }

            if (now - _stableSince >= StableSeconds)
                Finish("done", null, 0);
        }

        private static void Finish(string status, string detail, int exitCode)
        {
            if (_finished) return;
            _finished = true;
            var result = new Result
            {
                status = status,
                detail = detail ?? "",
                unityVersion = Application.unityVersion,
                compileFailed = (bool)UnityEditorUtility.GetProperty("scriptCompilationFailed").GetValue(null),
            };
            File.WriteAllText(ResultPath, JsonUtility.ToJson(result, true), Utf8);
            Debug.Log("[VPAI E2E] finished: " + status + (detail != null ? " (" + detail + ")" : ""));
            EditorApplication.Exit(exitCode);
        }

        private static readonly string RequiredModules = Environment.GetEnvironmentVariable("VPAI_E2E_REQUIRE_MODULES");

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandleW(string moduleName);

        /// Returns null when every required native module is loaded in this process, otherwise the problem.
        private static string CheckRequiredModules()
        {
            if (string.IsNullOrEmpty(RequiredModules)) return null;
            if (Application.platform != RuntimePlatform.WindowsEditor)
                return "requireLoadedModules is only supported on Windows";
            var missing = RequiredModules.Split(';').Where(m => m.Length != 0 && GetModuleHandleW(m) == IntPtr.Zero).ToList();
            if (missing.Count == 0)
            {
                Debug.Log("[VPAI E2E] required native modules are loaded: " + RequiredModules);
                return null;
            }
            return "native modules not loaded when the installer ran: " + string.Join(", ", missing.ToArray());
        }

        private static void MarkStarted()
        {
            if (!File.Exists(StartedPath)) File.WriteAllText(StartedPath, "", Utf8);
        }

        private static int CountRecordedDialogs()
        {
            if (!File.Exists(DialogsPath)) return 0;
            return File.ReadAllLines(DialogsPath, Utf8).Count(l => l.Trim().Length != 0);
        }

        private static string[] LoadAnswers()
        {
            if (!File.Exists(AnswersPath)) return new string[0];
            var answers = JsonUtility.FromJson<Answers>(File.ReadAllText(AnswersPath, Utf8));
            return answers != null && answers.answers != null ? answers.answers : new string[0];
        }

        private static void Append(DialogRecord dialog)
        {
            File.AppendAllText(DialogsPath, JsonUtility.ToJson(dialog) + "\n", Utf8);
        }

        private static double ReadDouble(string name, double defaultValue)
        {
            double value;
            var env = Environment.GetEnvironmentVariable(name);
            return env != null && double.TryParse(env, System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out value) ? value : defaultValue;
        }

        [Serializable]
        private class Answers
        {
            public string[] answers;
        }

        [Serializable]
        private class DialogRecord
        {
            public string title;
            public string message;
            public string ok;
            public string cancel;
            public string answer;

            public bool HasCancel { get { return !string.IsNullOrEmpty(cancel); } }

            public static DialogRecord From(object[] args)
            {
                return new DialogRecord
                {
                    title = args.Length > 0 ? args[0] as string : null,
                    message = args.Length > 1 ? args[1] as string : null,
                    ok = args.Length > 2 ? args[2] as string : null,
                    cancel = args.Length > 3 ? args[3] as string : null,
                };
            }
        }

        [Serializable]
        private class Result
        {
            public string status;
            public string detail;
            public string unityVersion;
            public bool compileFailed;
        }
    }
}

// Native methods are bound by full type name, so this calls the native DisplayDialog of Unity 2019.4
// even while Unity's own EditorUtility.DisplayDialog is patched.
namespace UnityEditor
{
    internal static class EditorUtility
    {
        [MethodImpl(MethodImplOptions.InternalCall)]
        public static extern bool DisplayDialog(string title, string message, string ok, string cancel);
    }
}
