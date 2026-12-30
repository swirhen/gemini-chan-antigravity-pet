import { chmodSync, closeSync, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import https from 'node:https';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';
import { desktopLauncherPath, desktopRuntimeDir, readJson, readRegularText, runtimeDataDirectory, writeAtomic, writeJson } from '../../scripts/runtime-paths.mjs';
import { compareVersions } from './update-checker.mjs';

const defaultRepository = 'OrangeOrcaDraws/gemini-chan-antigravity-pet';
const defaultInstallDir = fileURLToPath(new URL('../..', import.meta.url));
const manifestPathFor = dir => join(dir, 'plugin.json');
const excluded = new Set(['.git', '.github', '.DS_Store', '.runtime', 'node_modules']);
const requiredFiles = ['plugin.json', 'hooks.json', 'package.json', 'sidecars/gemini_chan/main.mjs', 'scripts/install.mjs'];
const posixExecutables = ['scripts/run-hook.sh', 'scripts/install.sh'];
const lockWait = new Int32Array(new SharedArrayBuffer(4));

export const allowedArchiveHosts = new Set([
  'github.com',
  'codeload.github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]);

function withinDirectory(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..'));
}

export function releaseArchiveUrl(releaseUrl, version, repository = defaultRepository) {
  if (typeof releaseUrl !== 'string' || typeof version !== 'string' || !version) return null;
  const prefix = 'https://github.com/' + repository + '/releases/tag/';
  if (!releaseUrl.startsWith(prefix)) return null;
  let tag;
  try { tag = decodeURIComponent(releaseUrl.slice(prefix.length)); }
  catch { return null; }
  if (tag !== 'v' + version && tag !== version) return null;
  return `https://github.com/${repository}/archive/refs/tags/${encodeURIComponent(tag)}.tar.gz`;
}

function validateDownloadUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error('Invalid archive URL'); }
  if (parsed.protocol !== 'https:' || !allowedArchiveHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error('Blocked archive host: ' + parsed.hostname);
  }
  return parsed;
}

export async function downloadArchiveStream(url, {
  get = https.get,
  maxRedirects = 5,
  timeoutMs = 180_000,
  idleTimeoutMs = 60_000
} = {}) {
  let current = validateDownloadUrl(url);
  const controller = new AbortController();
  const overallTimer = setTimeout(() => controller.abort(new Error('Archive download timed out')), timeoutMs);
  overallTimer.unref?.();

  try {
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      const response = await new Promise((resolvePromise, reject) => {
        const req = get(current.href, {
          agent: false,
          signal: controller.signal,
          headers: { 'User-Agent': 'Gemini-chan-updater', Accept: 'application/octet-stream' }
        }, resolvePromise);
        req.setTimeout(idleTimeoutMs, () => req.destroy(new Error('Archive request timed out')));
        req.once('error', reject);
      });

      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers?.location;
        response.destroy();
        if (!location || redirects === maxRedirects) throw new Error('Too many archive redirects');
        current = validateDownloadUrl(new URL(location, current).href);
        continue;
      }
      if (status !== 200) {
        response.destroy();
        throw new Error('Archive download failed with status ' + status);
      }
      response.setTimeout?.(idleTimeoutMs, () => response.destroy(new Error('Archive stream timed out')));
      response.once('close', () => clearTimeout(overallTimer));
      response.once('end', () => clearTimeout(overallTimer));
      response.once('error', () => clearTimeout(overallTimer));
      return response;
    }
    throw new Error('Archive redirect loop');
  } catch (error) {
    clearTimeout(overallTimer);
    throw error;
  }
}

function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function parseTarNumber(block, start, length) {
  const slice = block.subarray(start, start + length);
  if (slice[0] & 0x80) {
    let value = 0;
    for (let i = 1; i < slice.length; i++) value = value * 256 + slice[i];
    return value;
  }
  const text = readTarString(block, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('Invalid octal header field');
  return Number.parseInt(text, 8);
}

function verifyTarChecksum(block) {
  const stored = parseTarNumber(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  if (sum !== stored) throw new Error('Corrupt tar header checksum');
}

function parsePaxRecords(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(buffer.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > buffer.length) {
      throw new Error('Invalid PAX record');
    }
    const line = buffer.subarray(space + 1, offset + length).toString('utf8');
    const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
    const eq = trimmed.indexOf('=');
    if (eq > 0) records[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    offset += length;
  }
  return records;
}

function isZeroBlock(block) {
  for (let i = 0; i < 512; i++) if (block[i] !== 0) return false;
  return true;
}

export async function extractTarGz(compressedStream, destDir, {
  maxCompressedBytes = 256 * 1024 * 1024,
  maxExtractedBytes = 512 * 1024 * 1024,
  maxFiles = 10_000,
  platform = process.platform
} = {}) {
  const rootDir = resolve(destDir);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });

  let compressedBytes = 0;
  let extractedBytes = 0;
  let fileCount = 0;
  let rootPrefix = null;
  let sawEntry = false;
  let zeroBlocks = 0;

  let headerBuf = Buffer.alloc(0);
  let active = null; // { kind: 'file'|'meta'|'skip', fd, target, remaining, pad, metaType, chunks }
  let nextOverrides = {};

  function resolveEntryPath(rawName) {
    if (typeof rawName !== 'string' || !rawName || rawName.includes('\0') || rawName.includes('\\')) {
      throw new Error('Invalid archive entry path');
    }
    let clean = rawName;
    while (clean.startsWith('./')) clean = clean.slice(2);
    if (!clean || clean.startsWith('/')) throw new Error('Unsafe archive entry path: ' + rawName);
    const segments = clean.split('/').filter(Boolean);
    if (!segments.length || segments.some(seg => seg === '..' || seg === '.' || /^[A-Za-z]:/.test(seg))) {
      throw new Error('Unsafe archive path segment: ' + rawName);
    }
    if (rootPrefix === null) rootPrefix = segments[0];
    else if (segments[0] !== rootPrefix) throw new Error('Archive must contain a single top-level directory');
    const relSegments = segments.slice(1);
    if (!relSegments.length) return null;
    const target = resolve(rootDir, ...relSegments);
    if (!withinDirectory(rootDir, target) || target === rootDir) {
      throw new Error('Archive path escapes destination');
    }
    return target;
  }

  function closeActive() {
    if (active?.fd !== undefined && active.fd !== null) {
      const fd = active.fd;
      active.fd = null;
      closeSync(fd);
    }
  }

  function consumeHeader(block) {
    if (isZeroBlock(block)) {
      zeroBlocks++;
      return;
    }
    zeroBlocks = 0;
    verifyTarChecksum(block);

    const typeByte = block[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const prefix = readTarString(block, 345, 155);
    const baseName = readTarString(block, 0, 100);
    const rawName = nextOverrides.path ?? (prefix ? prefix + '/' + baseName : baseName);
    const size = nextOverrides.size ?? parseTarNumber(block, 124, 12);
    const mode = parseTarNumber(block, 100, 8);
    nextOverrides = {};

    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid tar entry size');
    const pad = (512 - (size % 512)) % 512;

    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
      if (size > 64 * 1024) throw new Error('Archive metadata entry too large');
      active = { kind: 'meta', metaType: typeflag, remaining: size, pad, chunks: [] };
      if (size === 0 && pad === 0) active = null;
      return;
    }
    if (typeflag === '5') {
      sawEntry = true;
      const target = resolveEntryPath(rawName);
      if (target) mkdirSync(target, { recursive: true });
      if (size > 0 || pad > 0) active = { kind: 'skip', remaining: size, pad };
      return;
    }
    if (typeflag === '0') {
      sawEntry = true;
      fileCount++;
      if (fileCount > maxFiles) throw new Error('Archive exceeds maximum file count');
      extractedBytes += size;
      if (extractedBytes > maxExtractedBytes) throw new Error('Archive exceeds maximum extracted size');
      const target = resolveEntryPath(rawName);
      if (!target) throw new Error('Unexpected top-level file in archive');
      mkdirSync(dirname(target), { recursive: true });
      const fileMode = platform === 'win32' ? 0o666 : ((mode & 0o111) ? 0o755 : 0o644);
      const fd = openSync(target, 'wx', fileMode);
      if (size === 0) {
        closeSync(fd);
        if (pad > 0) active = { kind: 'skip', remaining: 0, pad };
      } else {
        active = { kind: 'file', fd, remaining: size, pad };
      }
      return;
    }
    throw new Error('Unsupported archive entry type: ' + typeflag);
  }

  function processUncompressed(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (active) {
        if (active.remaining > 0) {
          const take = Math.min(active.remaining, chunk.length - offset);
          const slice = chunk.subarray(offset, offset + take);
          offset += take;
          active.remaining -= take;
          if (active.kind === 'file') {
            writeSync(active.fd, slice);
          } else if (active.kind === 'meta') {
            active.chunks.push(Buffer.from(slice));
          }
          if (active.remaining === 0) {
            if (active.kind === 'file') closeActive();
            else if (active.kind === 'meta') {
              const payload = Buffer.concat(active.chunks);
              if (active.metaType === 'x') {
                const records = parsePaxRecords(payload);
                if (typeof records.path === 'string') nextOverrides.path = records.path;
                if (records.size !== undefined) {
                  const parsedSize = Number(records.size);
                  if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw new Error('Invalid PAX size');
                  nextOverrides.size = parsedSize;
                }
              } else if (active.metaType === 'L') {
                const nul = payload.indexOf(0);
                nextOverrides.path = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
              }
            }
            if (active.pad === 0) active = null;
          }
        } else if (active.pad > 0) {
          const skip = Math.min(active.pad, chunk.length - offset);
          offset += skip;
          active.pad -= skip;
          if (active.pad === 0) active = null;
        }
        continue;
      }

      if (headerBuf.length > 0) {
        const need = 512 - headerBuf.length;
        const take = Math.min(need, chunk.length - offset);
        headerBuf = Buffer.concat([headerBuf, chunk.subarray(offset, offset + take)]);
        offset += take;
        if (headerBuf.length === 512) {
          const block = headerBuf;
          headerBuf = Buffer.alloc(0);
          consumeHeader(block);
        }
      } else if (chunk.length - offset >= 512) {
        const block = chunk.subarray(offset, offset + 512);
        offset += 512;
        consumeHeader(block);
      } else {
        headerBuf = Buffer.from(chunk.subarray(offset));
        offset = chunk.length;
      }
    }
  }

  const gunzip = createGunzip();
  try {
    await new Promise((resolvePromise, reject) => {
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        closeActive();
        compressedStream.destroy?.();
        gunzip.destroy();
        reject(error);
      };

      compressedStream.on('data', chunk => {
        compressedBytes += chunk.length;
        if (compressedBytes > maxCompressedBytes) {
          fail(new Error('Archive exceeds maximum compressed size'));
          return;
        }
        if (!gunzip.write(chunk)) compressedStream.pause?.();
      });
      gunzip.on('drain', () => compressedStream.resume?.());
      compressedStream.once('end', () => gunzip.end());
      compressedStream.once('error', fail);

      gunzip.on('data', chunk => {
        try { processUncompressed(chunk); }
        catch (error) { fail(error); }
      });
      gunzip.once('error', fail);
      gunzip.once('end', () => {
        if (settled) return;
        if (active || headerBuf.length > 0 || !sawEntry || zeroBlocks === 0) {
          fail(new Error('Truncated or empty archive'));
          return;
        }
        settled = true;
        resolvePromise();
      });
    });
  } finally {
    closeActive();
  }

  return { fileCount, extractedBytes };
}

function isWindowsContention(error, platform) {
  return platform === 'win32' && ['EACCES', 'EPERM', 'EBUSY'].includes(error?.code);
}

function copyWithRetry(source, target, platform) {
  for (let attempt = 0; ; attempt++) {
    try {
      cpSync(source, target, {
        recursive: true,
        force: true,
        filter: path => !excluded.has(basename(path))
      });
      return;
    } catch (error) {
      if (!isWindowsContention(error, platform) || attempt >= 5) throw error;
      Atomics.wait(lockWait, 0, 0, 50 * (attempt + 1));
    }
  }
}

function acquireAsyncLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const tryOpen = () => {
    const fd = openSync(lockPath, 'wx', 0o600);
    const owner = fstatSync(fd);
    try { writeFileSync(fd, `${process.pid}:${Date.now()}`); }
    finally { closeSync(fd); }
    return owner;
  };
  let owner;
  try {
    owner = tryOpen();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      const existing = statSync(lockPath);
      const [pid, writtenAt] = readFileSync(lockPath, 'utf8').split(':').map(Number);
      let stale = false;
      if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
        try { process.kill(pid, 0); }
        catch (err) { stale = err.code === 'ESRCH'; }
      } else {
        stale = Date.now() - (Number.isFinite(writtenAt) && writtenAt > 0 ? writtenAt : existing.mtimeMs) > 300_000;
      }
      if (stale) {
        unlinkSync(lockPath);
        owner = tryOpen();
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  return () => {
    try {
      const current = statSync(lockPath, { throwIfNoEntry: false });
      if (current?.ino === owner.ino && current.dev === owner.dev) unlinkSync(lockPath);
    } catch {}
  };
}

export function createUpdateInstaller({
  installDir = defaultInstallDir,
  currentVersion = readJson(manifestPathFor(defaultInstallDir))?.version,
  stagingParent = runtimeDataDirectory,
  launcherPath = desktopLauncherPath,
  nodePathFile = join(dirname(desktopRuntimeDir), 'node-path'),
  repository = defaultRepository,
  platform = process.platform,
  execPath = process.execPath,
  download = downloadArchiveStream,
  readAvailable = () => null,
  onBeforeApply
} = {}) {
  let state = { status: 'idle', version: null };
  let inFlight;
  let cachedManifest = { mtimeMs: -1, version: null };

  function readDiskVersion() {
    try {
      const manifestPath = manifestPathFor(installDir);
      const mtimeMs = statSync(manifestPath).mtimeMs;
      if (cachedManifest.mtimeMs === mtimeMs) return cachedManifest.version;
      const version = readJson(manifestPath)?.version ?? null;
      cachedManifest = { mtimeMs, version };
      return version;
    } catch {
      return null;
    }
  }

  function status() {
    if (state.status === 'updating') return { status: 'updating', version: state.version };
    const diskVersion = readDiskVersion();
    if (diskVersion && compareVersions(diskVersion, currentVersion) === 1) {
      return { status: 'installed', version: diskVersion };
    }
    if (state.status === 'installed' || state.status === 'failed') {
      return { status: state.status, version: state.version };
    }
    return null;
  }

  async function install(requestedVersion) {
    if (inFlight) return await inFlight;
    const available = readAvailable();
    const targetVersion = available?.version;
    if (!targetVersion || compareVersions(targetVersion, currentVersion) !== 1 ||
        (requestedVersion !== undefined && requestedVersion !== targetVersion)) {
      return { status: 'failed', version: targetVersion ?? null };
    }

    const diskVersion = readDiskVersion();
    if (diskVersion && compareVersions(diskVersion, targetVersion) >= 0 &&
        compareVersions(diskVersion, currentVersion) === 1) {
      state = { status: 'installed', version: diskVersion };
      return { status: 'installed', version: diskVersion };
    }

    const archiveUrl = releaseArchiveUrl(available.releaseUrl, targetVersion, repository);
    if (!archiveUrl) return { status: 'failed', version: targetVersion };

    const releaseLock = acquireAsyncLock(join(stagingParent, 'update-install.lock'));
    if (!releaseLock) return { status: 'updating', version: targetVersion };

    state = { status: 'updating', version: targetVersion };
    let stagingDir;
    inFlight = (async () => {
      try {
        mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
        stagingDir = mkdtempSync(join(stagingParent, 'update-staging-'));
        const stream = await download(archiveUrl);
        await extractTarGz(stream, stagingDir, { platform });

        for (const rel of requiredFiles) {
          if (!existsSync(join(stagingDir, rel))) throw new Error('Release archive missing ' + rel);
        }
        const stagedManifest = readJson(manifestPathFor(stagingDir));
        if (stagedManifest?.name !== 'gemini-chan' || compareVersions(stagedManifest?.version, targetVersion) !== 0) {
          throw new Error('Release manifest version mismatch');
        }

        if (onBeforeApply) await onBeforeApply();

        mkdirSync(installDir, { recursive: true });
        for (const entry of readdirSync(stagingDir)) {
          if (excluded.has(entry) || entry === 'hooks.json' || entry === 'plugin.json') continue;
          copyWithRetry(join(stagingDir, entry), join(installDir, entry), platform);
        }

        const rawHooks = readRegularText(join(stagingDir, 'hooks.json'));
        const finalHooks = platform === 'win32'
          ? rawHooks.replaceAll('./scripts/run-hook.sh', 'node ./scripts/hook-bridge.mjs') : rawHooks;
        writeAtomic(join(installDir, 'hooks.json'), finalHooks);

        if (platform !== 'win32') {
          for (const rel of posixExecutables) {
            const target = join(installDir, rel);
            if (existsSync(target)) chmodSync(target, 0o755);
          }
        }

        try { writeAtomic(nodePathFile, execPath + '\n'); } catch {}
        const desktopDir = join(installDir, 'desktop');
        if (existsSync(join(desktopDir, 'package.json'))) {
          try { writeJson(launcherPath, { desktopDir, updatedAt: Date.now() }); } catch {}
        }

        // Write plugin.json last so the installed version only flips once every file is in place.
        const rawManifest = readRegularText(manifestPathFor(stagingDir));
        writeAtomic(manifestPathFor(installDir), rawManifest);
        cachedManifest = { mtimeMs: -1, version: null };

        state = { status: 'installed', version: targetVersion };
        return { status: 'installed', version: targetVersion };
      } catch {
        state = { status: 'failed', version: targetVersion };
        return { status: 'failed', version: targetVersion };
      } finally {
        if (stagingDir) {
          try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
        }
        releaseLock();
        inFlight = undefined;
      }
    })();
    return await inFlight;
  }

  return { status, install };
}
