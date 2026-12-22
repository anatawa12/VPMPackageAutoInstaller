// Tiny native plugin for the VPAI E2E native-dll-* scenarios (Windows x64).
// It only exists so that Unity keeps a native DLL loaded (and locked) inside a package while the
// installer updates that package. Build with ./build.sh; see README.md.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#ifndef VPAI_E2E_NATIVE_VERSION
#error define VPAI_E2E_NATIVE_VERSION
#endif

__declspec(dllexport) int vpai_e2e_native_version(void)
{
    return VPAI_E2E_NATIVE_VERSION;
}

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID reserved)
{
    (void)instance;
    (void)reason;
    (void)reserved;
    return TRUE;
}
