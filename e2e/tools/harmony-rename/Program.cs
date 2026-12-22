// Downloads the fat Harmony build and renames its assembly so that it can live next to
// other copies of 0Harmony.dll (VRCSDK, test tools, ...) in the same Unity project.
//
// usage: dotnet run --project e2e/tools/harmony-rename -- <output.dll> [--zip <local Harmony-Fat zip>]

using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using Mono.Cecil;

const string HarmonyZipUrl = "https://github.com/pardeike/Harmony/releases/download/v2.4.3/Harmony-Fat.2.4.3.0.zip";
const string HarmonyZipSha256 = "2aad201cc048899e3e0d558cc08173d91cfa4b8a2d6d9a5231fca5c295081880";
const string DefaultEntry = "net472/0Harmony.dll";
const string NewAssemblyName = "Anatawa12.VpaiE2E.Harmony";

string? output = null;
string? localZip = null;
var entryName = DefaultEntry;
for (var i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--zip": localZip = args[++i]; break;
        case "--entry": entryName = args[++i]; break;
        default: output = args[i]; break;
    }
}

if (output == null)
{
    Console.Error.WriteLine("usage: harmony-rename <output.dll> [--zip <Harmony-Fat zip>] [--entry net472/0Harmony.dll]");
    return 1;
}

byte[] zipBytes;
if (localZip != null)
{
    zipBytes = File.ReadAllBytes(localZip);
}
else
{
    Console.WriteLine($"downloading {HarmonyZipUrl}");
    using var http = new HttpClient();
    zipBytes = await http.GetByteArrayAsync(HarmonyZipUrl);
}

var actualHash = Convert.ToHexString(SHA256.HashData(zipBytes)).ToLowerInvariant();
if (actualHash != HarmonyZipSha256)
{
    Console.Error.WriteLine($"sha256 mismatch: expected {HarmonyZipSha256}, got {actualHash}");
    return 1;
}

using var archive = new ZipArchive(new MemoryStream(zipBytes), ZipArchiveMode.Read);
var entry = archive.GetEntry(entryName);
if (entry == null)
{
    Console.Error.WriteLine($"{entryName} not found in zip. entries: {string.Join(", ", archive.Entries.Select(e => e.FullName))}");
    return 1;
}

var dllStream = new MemoryStream();
using (var s = entry.Open()) s.CopyTo(dllStream);
dllStream.Position = 0;

using var assembly = AssemblyDefinition.ReadAssembly(dllStream, new ReaderParameters { ReadingMode = ReadingMode.Immediate });
var oldName = assembly.Name.Name;
assembly.Name.Name = NewAssemblyName;
// keep the original style (0Harmony's module name has no extension)
assembly.MainModule.Name = assembly.MainModule.Name.EndsWith(".dll") ? NewAssemblyName + ".dll" : NewAssemblyName;
// drop strong name (if any): the signature would be invalid after renaming
assembly.Name.PublicKey = Array.Empty<byte>();
assembly.Name.PublicKeyToken = Array.Empty<byte>();
assembly.Name.HasPublicKey = false;
assembly.MainModule.Attributes &= ~ModuleAttributes.StrongNameSigned;

Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(output))!);
assembly.Write(output);
Console.WriteLine($"renamed {oldName} {assembly.Name.Version} ({entryName}) -> {NewAssemblyName}: {output}");
return 0;
