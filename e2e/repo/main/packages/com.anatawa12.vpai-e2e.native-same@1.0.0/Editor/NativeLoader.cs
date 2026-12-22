// Loads Plugins/x86_64/vpai_e2e_native.dll when the editor starts, so that Unity holds it
// while the installer updates this package (VPAI E2E native-dll-* scenarios). See e2e/native-fixture.
#if UNITY_EDITOR_WIN
using System.Runtime.InteropServices;
using UnityEditor;
using UnityEngine;

namespace Anatawa12.VpaiE2E.Native
{
    [InitializeOnLoad]
    internal static class NativeLoader
    {
        [DllImport("vpai_e2e_native")]
        private static extern int vpai_e2e_native_version();

        static NativeLoader()
        {
            Debug.Log("[VPAI E2E native] vpai_e2e_native.dll version " + vpai_e2e_native_version());
        }
    }
}
#endif
