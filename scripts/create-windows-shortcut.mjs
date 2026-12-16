import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function pngToIco(pngBuffer) {
  if (pngBuffer.length < 24 || pngBuffer.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('logo.png is not a valid PNG file');
  }
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image
  header.writeUInt8(width >= 256 ? 0 : width, 6);
  header.writeUInt8(height >= 256 ? 0 : height, 7);
  header.writeUInt8(0, 8); // color count
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // planes
  header.writeUInt16LE(32, 12); // bit count
  header.writeUInt32LE(pngBuffer.length, 14); // bytes in res
  header.writeUInt32LE(22, 18); // image offset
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
$ws = New-Object -ComObject WScript.Shell
$targets = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Gemini-chan.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Gemini-chan.lnk')
)
foreach ($lnkPath in $targets) {
  $s = $ws.CreateShortcut($lnkPath)
  $s.TargetPath = '${electronExe.replace(/'/g, "''")}'
  $s.Arguments = '"${desktopDir.replace(/'/g, "''")}"'
  $s.WorkingDirectory = '${pluginDir.replace(/'/g, "''")}'
  $s.IconLocation = '${icoPath.replace(/'/g, "''")},0'
  $s.Description = 'Gemini-chan Desktop Pet'
  $s.Save()
  Write-Output $lnkPath
}
`;

const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
  encoding: 'utf8'
});
console.log('Icon:', icoPath);
console.log('Shortcuts:\n' + output.trim());
