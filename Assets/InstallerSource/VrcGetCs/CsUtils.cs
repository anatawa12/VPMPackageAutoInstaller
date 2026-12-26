// ReSharper disable InconsistentNaming

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using JetBrains.Annotations;
using SemanticVersioning;
using Version = SemanticVersioning.Version;
using Range = SemanticVersioning.Range;
using SystemPath = System.IO.Path;

namespace Anatawa12.VrcGet
{
    /// <summary> represents &amp;std::path::Path or std::path::PathBuf </summary>
    internal sealed class Path : IEquatable<Path>
    {
        [NotNull] private readonly string value;

        public Path([NotNull] string value) => this.value = value ?? throw new ArgumentNullException(nameof(value));

        public Path join(Path segment) => new Path(SystemPath.Combine(value, segment.value));
        public Path joined(Path segment) => join(segment);
        
        public Path join(string segment) => new Path(SystemPath.Combine(value, segment));
        public Path joined(string segment) => join(segment);

        [CanBeNull]
        public Path parent()
        {
            var parent = SystemPath.GetDirectoryName(value);
            return parent == null ? null : new Path(parent);
        }

        public Path strip_prefix(Path prefix)
        {
            // this is not complete implementation but this works in most case
            if (!value.StartsWith(prefix.AsString, StringComparison.Ordinal)) return null;
            var stripped = value.Substring(prefix.AsString.Length);
            var slashes = 0;
            while (slashes < stripped.Length &&
                   (stripped[slashes] == SystemPath.DirectorySeparatorChar ||
                    stripped[slashes] == SystemPath.AltDirectorySeparatorChar))
                slashes++;
            if (slashes != 0) stripped = stripped.Substring(slashes);
            return new Path(stripped);
        }

        public Path with_extension(string extension) => new Path(SystemPath.ChangeExtension(value, extension));

        public bool has_root() => SystemPath.IsPathRooted(value);

        public override string ToString() => value;
        public string AsString => value;
        public bool Equals(Path other) =>
            !ReferenceEquals(null, other) && (ReferenceEquals(this, other) || value == other.value);
        public static bool operator ==(Path left, Path right) => Equals(left, right);
        public static bool operator !=(Path left, Path right) => !Equals(left, right);
        public override bool Equals(object obj) => ReferenceEquals(this, obj) || obj is Path other && Equals(other);
        public override int GetHashCode() => value.GetHashCode();
    }

    // I use this class to keep original range representation
    internal sealed class VersionRange
    {
        private readonly Range _range;
        [NotNull] private readonly string _original;

        private VersionRange([NotNull] string range)
        {
            if (range == null) throw new ArgumentNullException(nameof(range));
            _range = Range.Parse(range);
            _original = range;
        }

        public static VersionRange Parse(string range) => new VersionRange(range);

        public bool matches(Version installed) => _range.IsSatisfied(installed);

        public bool matches(Version installed, bool includePrerelease) =>
            _range.IsSatisfied(installed, includePrerelease);

        public bool match_pre(Version installed, bool includePrerelease) => matches(installed, includePrerelease);

        public bool match_pre(Version installed, PrereleaseAcceptance allow_prerelease)
        {
            switch (allow_prerelease)
            {
                case PrereleaseAcceptance.Deny:
                    return !installed.IsPreRelease && matches(installed, false);
                case PrereleaseAcceptance.Allow:
                    return matches(installed, true);
                default:
                    return matches(installed, false);
            }
        }

        private bool Equals(VersionRange other) => _original == other._original;

        public override bool Equals(object obj) =>
            ReferenceEquals(this, obj) || obj is VersionRange other && Equals(other);

        public override int GetHashCode() => _original.GetHashCode();

        public override string ToString() => _original;

        public static VersionRange same_or_later(Version depVersion)
        {
            return new VersionRange($">={depVersion}");
        }

        public bool contains_pre() => ToString().Contains('-');
    }

    internal enum PrereleaseAcceptance
    {
        Deny,
        Allow,
        Minimum,
    }

    internal sealed class DependencyRange
    {
        [NotNull] private readonly VersionRange _original;

        private DependencyRange([NotNull] VersionRange version) => _original = version ?? throw new ArgumentNullException(nameof(version));
        public DependencyRange(Version version) => _original = VersionRange.Parse(version.ToString());

        public static DependencyRange Parse(string get) => new DependencyRange(VersionRange.Parse(get));
        public override bool Equals(object obj) => ReferenceEquals(this, obj) || obj is DependencyRange other && _original.Equals(other._original);
        public override int GetHashCode() => _original.GetHashCode();
        public override string ToString() => _original.ToString();

        [CanBeNull]
        public Version as_single_version() => Version.TryParse(_original.ToString(), out var parsed) ? parsed : null;
        public bool matches(Version version)
        {
            if (as_single_version() is Version single)
                return single <= version;
            else
                return _original.match_pre(version, true);
        }
        public VersionRange as_range() => as_single_version() is Version version ? VersionRange.same_or_later(version) : _original;
    }

    static class CsUtils
    {
        public static bool split_once(this string input, char separator, out string left, out string right)
        {
            var index = input.IndexOf(separator);
            if (index == -1)
            {
                left = null;
                right = null;
                return false;
            }

            left = input.Substring(0, index);
            right = input.Substring(index + 1);
            return true;
        }

        public static TValue entry_or_default<TKey, TValue>(this Dictionary<TKey, TValue> self, TKey key) where TValue : new()
        {
            if (!self.TryGetValue(key, out var value))
                self.Add(key, value = new TValue());
            return value;
        }

        public static void insert<TKey, TValue>(this Dictionary<TKey, TValue> self, TKey key, TValue value) => self[key] = value;

        public static void insert<T>(this HashSet<T> self, T value) => self.Add(value);

        public static void push<T>(this List<T> self, T value) => self.Add(value);

        public static T replace<T>(ref T place, T value)
        {
            var old = place;
            place = value;
            return old;
        }

        public static bool is_pre(this Version version) => version.IsPreRelease;


        public static async Task WriteAllText(Path path, string content) =>
            await Task.Run(() => Fs.WriteAllText(path.AsString, content));

        /// Atomically writes file.
        /// This works as:
        /// 1. Create new file with different name
        /// 2. Write contents and flush data
        /// 3. Rename it to the filename
        public static async Task write_atomic(Path path, string content) =>
            await Task.Run(() =>
            {
                var target = path.AsString;
                string temp_path;
                FileStream temp;
                for (var i = 0u;; i++)
                {
                    temp_path = $"{target}.temp.{i}";
                    try
                    {
                        temp = Fs.OpenStream(temp_path, FileMode.CreateNew, FileAccess.Write);
                        break;
                    }
                    catch (IOException) when (Fs.FileExists(temp_path))
                    {
                    }
                }

                try
                {
                    using (temp)
                    {
                        var bytes = new System.Text.UTF8Encoding(false).GetBytes(content);
                        temp.Write(bytes, 0, bytes.Length);
                        temp.Flush(true);
                    }
                }
                catch
                {
                    try { Fs.DeleteFile(temp_path); } catch { /* ignore errors */ }
                    throw;
                }

                Fs.RenameFile(temp_path, target);
            });
        public static async Task create_dir_all(Path path) =>
            await Task.Run(() => Fs.CreateDirectory(path.AsString));
        public static async Task remove_dir_all(Path path) =>
            await Task.Run(() => Fs.DeleteDirectory(path.AsString, true));
        public static async Task remove_file(Path path) =>
            await Task.Run(() => Fs.DeleteFile(path.AsString));

        public static void AddAllTo<T>(this IEnumerable<T> self, List<T> collection)
        {
            collection.AddRange(self);
        }

        public static void AddAllTo<T>(this IEnumerable<T> self, HashSet<T> collection)
        {
            foreach (var value in self)
                collection.Add(value);
        }

        public static int len<T>(this ICollection<T> self) => self.Count;
        public static void retain<T>(this List<T> self, Predicate<T> match) => self.RemoveAll(x => !match(x));

        public static void retain<T>(this LinkedList<T> self, Predicate<T> match)
        {
            var iter = self.First;
            while (iter != null)
            {
                var current = iter;
                var value = iter.Value;
                iter = iter.Next;
                if (!match(value))
                    self.Remove(current);
            }
        }

        public static T? pop_back<T>(this LinkedList<T> self) where T : struct
        {
            var result = self.First?.Value;
            if (result != null) self.RemoveFirst();
            return result;
        }

        public static void push_back<T>(this LinkedList<T> self, T value) => self.AddLast(value);

        [CanBeNull]
        public static TValue get<TKey, TValue>(this IReadOnlyDictionary<TKey, TValue> self, TKey key)
        {
            self.TryGetValue(key, out var result);
            return result;
        }

        public static IEnumerable<T> DistinctBy<T, TKey>(this IEnumerable<T> self, Func<T, TKey> keySelector)
        {
            return self.Distinct(new KeyEqualityComparer<T, TKey>(keySelector));
        }

        public static async Task ReadExactAsync(this Stream stream, byte[] buffer)
        {
            int offset = 0;
            int read;
            while ((read = await stream.ReadAsync(buffer, offset, buffer.Length - offset)) != 0)
            {
                offset += read;
                if (offset == buffer.Length) return;
            }

            throw new EndOfStreamException("Unexpected EOS");
        }

        public static void Deconstruct<TKey, TValue>(this KeyValuePair<TKey, TValue> self, out TKey key,
            out TValue value) => (key, value) = (self.Key, self.Value);

        // simplified MaxBy from dotnet 7
        public static TSource MaxBy<TSource, TKey>(this IEnumerable<TSource> source, Func<TSource, TKey> keySelector)
        {
            var comparer = Comparer<TKey>.Default;

            using (IEnumerator<TSource> e = source.GetEnumerator())
            {
                if (!e.MoveNext())
                {
                    return default;
                }

                var value = e.Current;
                var key = keySelector(value);

                while (e.MoveNext())
                {
                    var nextValue = e.Current;
                    var nextKey = keySelector(nextValue);

                    if (comparer.Compare(nextKey, key) <= 0) continue;

                    key = nextKey;
                    value = nextValue;
                }

                return value;
            }
        }
    }

    internal class KeyEqualityComparer<T, TKey> : IEqualityComparer<T>
    {
        private readonly Func<T, TKey> _keySelector;

        public KeyEqualityComparer(Func<T, TKey> keySelector)
        {
            _keySelector = keySelector;
        }

        public bool Equals(T x, T y) => _keySelector(x).Equals(_keySelector(y));

        public int GetHashCode(T obj) => _keySelector(obj).GetHashCode();
    }

    internal class VrcGetException : Exception
    {
        public VrcGetException(string message) : base(message)
        {
        }

        public VrcGetException(string message, Exception innerException) : base(message, innerException)
        {
        }
    }

    internal class OfflineModeException : VrcGetException
    {
        public OfflineModeException() : base("Offline Mode") {}
    }

    // VPAI: Mono in Unity doesn't add \\?\ to long paths on Windows, so we add it when Mono accepts \\?\ paths.
    // Mono in Unity 2019 rejects \\?\ paths with ArgumentException, so we use paths as is there.
    // CoreCLR adds \\?\ by itself.
    internal static class Fs
    {
        private const string ExtendedPrefix = @"\\?\";
        private static readonly bool use_extended_path = detect_extended_path();

        private static bool detect_extended_path()
        {
            if (SystemPath.DirectorySeparatorChar != '\\' || Type.GetType("Mono.Runtime") == null) return false;
            var cwd = Directory.GetCurrentDirectory();
            if (!is_drive_path(cwd)) return false;
            try
            {
                File.GetAttributes(ExtendedPrefix + cwd);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool is_drive_path(string path) =>
            path.Length >= 3 && path[1] == ':' && (path[2] == '\\' || path[2] == '/');

        private static string os(string path)
        {
            if (!use_extended_path || path.StartsWith(ExtendedPrefix, StringComparison.Ordinal)) return path;
            var full = SystemPath.GetFullPath(path).Replace('/', '\\');
            return is_drive_path(full) ? ExtendedPrefix + full : path;
        }

        private static string from_os(string path) =>
            path.StartsWith(ExtendedPrefix, StringComparison.Ordinal) ? path.Substring(ExtendedPrefix.Length) : path;

        public static bool FileExists(string path) => File.Exists(os(path));
        public static bool DirectoryExists(string path) => Directory.Exists(os(path));
        public static void CreateDirectory(string path) => Directory.CreateDirectory(os(path));
        public static void DeleteDirectory(string path, bool recursive = false) => Directory.Delete(os(path), recursive);
        public static void DeleteFile(string path) => File.Delete(os(path));
        public static void MoveDirectory(string from, string to) => Directory.Move(os(from), os(to));
        public static void MoveFile(string from, string to) => File.Move(os(from), os(to));

        /// Renames file like std::fs::rename; `to` is replaced if it exists.
        public static void RenameFile(string from, string to)
        {
            if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
            {
                // File.Replace is ReplaceFileW, which opens `from` without sharing and renames twice.
                if (!MoveFileExW(win32(from), win32(to), MOVEFILE_REPLACE_EXISTING))
                {
                    var error = Marshal.GetLastWin32Error();
                    throw new IOException($"{new Win32Exception(error).Message}: '{from}' -> '{to}'",
                        unchecked((int)0x80070000 | error));
                }
            }
            else if (File.Exists(to))
                File.Replace(from, to, null);
            else
                File.Move(from, to);
        }

        private const uint MOVEFILE_REPLACE_EXISTING = 1;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileExW(string from, string to, uint flags);

        // P/Invoke doesn't add \\?\ on any runtime.
        private static string win32(string path)
        {
            if (path.StartsWith(ExtendedPrefix, StringComparison.Ordinal)) return path;
            var full = SystemPath.GetFullPath(path).Replace('/', '\\');
            return is_drive_path(full) ? ExtendedPrefix + full : full;
        }

        public static void CopyFile(string from, string to) => File.Copy(os(from), os(to));
        public static FileStream OpenRead(string path) => File.OpenRead(os(path));
        public static FileStream Open(string path, FileMode mode, FileAccess access) => File.Open(os(path), mode, access);
        public static FileStream OpenStream(string path, FileMode mode, FileAccess access) =>
            new FileStream(os(path), mode, access);
        public static string ReadAllText(string path, Encoding encoding) => File.ReadAllText(os(path), encoding);
        public static void WriteAllText(string path, string content) => File.WriteAllText(os(path), content);
        public static string[] GetDirectories(string path) => Directory.GetDirectories(os(path)).Select(from_os).ToArray();
        public static string[] GetFileSystemEntries(string path) =>
            Directory.GetFileSystemEntries(os(path)).Select(from_os).ToArray();
        public static DirectoryInfo GetDirectoryInfo(string path) => new DirectoryInfo(os(path));
        public static void ExtractToFile(ZipArchiveEntry entry, string path, bool overwrite) =>
            entry.ExtractToFile(os(path), overwrite);
    }
}
