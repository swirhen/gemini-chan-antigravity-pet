import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_USER_MODEL_ID = 'com.gemini-chan.desktop';

function pngToIco(pngBuffer) {
  if (pngBuffer.length < 24 || pngBuffer.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('logo.png is not a valid PNG file');
  }
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header.writeUInt8(width >= 256 ? 0 : width, 6);
  header.writeUInt8(height >= 256 ? 0 : height, 7);
  header.writeUInt8(0, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(pngBuffer.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, pngBuffer]);
}

if (process.platform !== 'win32') {
  throw new Error('This script only supports Windows.');
}

const home = homedir();
const runtimeRoot = join(home, '.antigravity-gemini-chan');
const electronExe = join(runtimeRoot, 'desktop-runtime', 'node_modules', 'electron', 'dist', 'electron.exe');
const pluginDir = join(home, '.gemini', 'config', 'plugins', 'gemini-chan');
const desktopDir = join(pluginDir, 'desktop');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const logoCandidates = [join(pluginDir, 'assets', 'logo.png'), join(repoRoot, 'assets', 'logo.png')];
const logoPath = logoCandidates.find(p => existsSync(p));

if (!existsSync(electronExe)) throw new Error(`electron.exe not found: ${electronExe}`);
if (!existsSync(desktopDir)) throw new Error(`desktop directory not found: ${desktopDir}`);
if (!logoPath) throw new Error('logo.png not found');

mkdirSync(runtimeRoot, { recursive: true });
const icoPath = join(runtimeRoot, 'gemini-chan.ico');
writeFileSync(icoPath, pngToIco(readFileSync(logoPath)));

const psScript = `
$targets = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Gemini-chan.lnk')
)
$pinned = Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\Gemini-chan.lnk'
if (Test-Path $pinned) { $targets += $pinned }

$ws = New-Object -ComObject WScript.Shell
foreach ($lnkPath in $targets) {
  $s = $ws.CreateShortcut($lnkPath)
  $s.TargetPath = '${electronExe.replace(/'/g, "''")}'
  $s.Arguments = '"${desktopDir.replace(/'/g, "''")}" --show'
  $s.WorkingDirectory = '${pluginDir.replace(/'/g, "''")}'
  $s.IconLocation = '${icoPath.replace(/'/g, "''")},0'
  $s.Description = 'Gemini-chan Desktop Pet'
  $s.Save()
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ShortcutAppId {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PROPERTYKEY {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROPVARIANT {
    public ushort vt;
    public ushort wReserved1;
    public ushort wReserved2;
    public ushort wReserved3;
    public IntPtr p;
    public int p2;
  }

  [ComImport, Guid("0000010b-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPersistFile {
    void GetClassID(out Guid pClassID);
    [PreserveSig] int IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
    void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
    void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
  }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    void GetCount(out uint cProps);
    void GetAt(uint iProp, out PROPERTYKEY pkey);
    void GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    void SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    void Commit();
  }

  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  public class ShellLink {}

  [DllImport("ole32.dll")]
  private static extern int PropVariantClear(ref PROPVARIANT pvar);

  public static string SetAndVerify(string path, string appId) {
    var link = new ShellLink();
    var file = (IPersistFile)link;
    file.Load(path, 2); // STGM_READWRITE
    var store = (IPropertyStore)link;
    var key = new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
    var pv = new PROPVARIANT { vt = 31, p = Marshal.StringToCoTaskMemUni(appId) };
    try {
      store.SetValue(ref key, ref pv);
      store.Commit();
      file.Save(path, true);
    } finally {
      PropVariantClear(ref pv);
    }

    var verifyLink = new ShellLink();
    ((IPersistFile)verifyLink).Load(path, 0);
    PROPVARIANT readPv;
    ((IPropertyStore)verifyLink).GetValue(ref key, out readPv);
    try {
      return readPv.vt == 31 && readPv.p != IntPtr.Zero ? Marshal.PtrToStringUni(readPv.p) : "";
    } finally {
      PropVariantClear(ref readPv);
    }
  }
}
"@

foreach ($lnkPath in $targets) {
  $actualId = [ShortcutAppId]::SetAndVerify($lnkPath, '${APP_USER_MODEL_ID}')
  if ($actualId -ne '${APP_USER_MODEL_ID}') {
    throw "AppUserModelID mismatch: $actualId"
  }
  Write-Output "AppUserModelID: $actualId"
  Write-Output "Shortcut: $lnkPath"
}
`;

const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
  encoding: 'utf8'
});
console.log('Icon:', icoPath);
console.log(output.trim());
