import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import {
  createUpdateInstaller,
  downloadArchiveStream,
  extractTarGz,
  releaseArchiveUrl
} from '../sidecars/gemini_chan/update-installer.mjs';

function makeTarHeader({ name, size = 0, mode = 0o644, typeflag = '0', prefix = '' }) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) Buffer.from(prefix, 'utf8').copy(header, 345, 0, 155);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const body = entry.content !== undefined
      ? (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8'))
      : Buffer.alloc(0);
    chunks.push(makeTarHeader({ ...entry, size: body.length }));
    if (body.length > 0) {
      chunks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function makePaxRecord(key, value) {
  const rest = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(rest) + 1;
  while (Buffer.byteLength(String(len) + rest) !== len) {
    len = Buffer.byteLength(String(len) + rest);
  }
  return Buffer.from(String(len) + rest, 'utf8');
}

function makeReleaseArchive(version, { extraEntries = [], manifestName = 'gemini-chan', omitHooks = false } = {}) {
  const root = `gemini-chan-antigravity-pet-${version}`;
  const entries = [
    { name: 'pax_global_header', typeflag: 'g', content: makePaxRecord('comment', '0123456789abcdef') },
    { name: `${root}/`, typeflag: '5', mode: 0o755 },
    { name: `${root}/plugin.json`, content: JSON.stringify({ name: manifestName, version }) },
    { name: `${root}/package.json`, content: JSON.stringify({ name: 'gemini-chan', version }) },
    { name: `${root}/sidecars/gemini_chan/main.mjs`, content: `export const version = '${version}';\n` },
    { name: `${root}/sidecars/gemini_chan/quotes-id.json`, content: '{"states":{}}\n' },
    { name: `${root}/scripts/install.mjs`, content: 'export default true;\n' },
    { name: `${root}/scripts/run-hook.sh`, mode: 0o755, content: '#!/bin/sh\necho ok\n' },
    { name: `${root}/desktop/package.json`, content: JSON.stringify({ name: 'gemini-chan-desktop', version }) },
    ...(!omitHooks ? [{ name: `${root}/hooks.json`, content: '{"hooks":[{"command":"./scripts/run-hook.sh"}]}\n' }] : []),
    ...extraEntries
  ];
  return buildTarGz(entries);
}

test('releaseArchiveUrl accepts only validated release tags for the repository', () => {
  assert.equal(
    releaseArchiveUrl('https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/releases/tag/v2.1.1', '2.1.1'),
    'https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/archive/refs/tags/v2.1.1.tar.gz'
  );
  assert.equal(
    releaseArchiveUrl('https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/releases/tag/2.1.1', '2.1.1'),
    'https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/archive/refs/tags/2.1.1.tar.gz'
  );
  assert.equal(
    releaseArchiveUrl('https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/releases/tag/v2.1.2', '2.1.1'),
    null
  );
  assert.equal(
    releaseArchiveUrl('https://evil.example/OrangeOrcaDraws/gemini-chan-antigravity-pet/releases/tag/v2.1.1', '2.1.1'),
    null
  );
});

test('extractTarGz extracts POSIX/PAX/GNU long-name entries and rejects unsafe archives', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-tar-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const longRel = 'deep/' + 'segment-'.repeat(16) + 'file.txt';
  const paxPath = 'repo-1.0.0/' + longRel;
  const gnuPath = 'repo-1.0.0/gnu/' + 'longname-'.repeat(14) + 'ok.txt';
  const validBuf = buildTarGz([
    { name: 'pax_global_header', typeflag: 'g', content: makePaxRecord('comment', 'abc123') },
    { name: 'repo-1.0.0/PaxHeaders/x', typeflag: 'x', content: makePaxRecord('path', paxPath) },
    { name: 'repo-1.0.0/short', typeflag: '0', content: 'pax-payload' },
    { name: '././@LongLink', typeflag: 'L', content: Buffer.from(gnuPath + '\0', 'utf8') },
    { name: 'repo-1.0.0/truncated', typeflag: '0', content: 'gnu-payload' },
    { name: 'repo-1.0.0/run.sh', typeflag: '0', mode: 0o755, content: '#!/bin/sh\n' }
  ]);

  const out = join(dir, 'ok');
  const result = await extractTarGz(Readable.from([validBuf.subarray(0, 70), validBuf.subarray(70)]), out);
  assert.equal(result.fileCount, 3);
  assert.equal(readFileSync(join(out, longRel), 'utf8'), 'pax-payload');
  assert.equal(readFileSync(join(out, 'gnu/' + 'longname-'.repeat(14) + 'ok.txt'), 'utf8'), 'gnu-payload');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(out, 'run.sh')).mode & 0o777, 0o755);
  }

  for (const [label, badEntries] of [
    ['traversal', [{ name: 'repo-1.0.0/../escape.txt', content: 'bad' }]],
    ['absolute', [{ name: '/etc/passwd', content: 'bad' }]],
    ['symlink', [{ name: 'repo-1.0.0/link', typeflag: '2', content: '' }]],
    ['hardlink', [{ name: 'repo-1.0.0/link', typeflag: '1', content: '' }]],
    ['multi-root', [{ name: 'a/one.txt', content: '1' }, { name: 'b/two.txt', content: '2' }]]
  ]) {
    const target = join(dir, 'bad-' + label);
    await assert.rejects(
      () => extractTarGz(Readable.from([buildTarGz(badEntries)]), target),
      /Unsafe|Unsupported|single top-level|Invalid/,
      label
    );
  }

  const tinyLimitTarget = join(dir, 'bad-size');
  await assert.rejects(
    () => extractTarGz(Readable.from([validBuf]), tinyLimitTarget, { maxCompressedBytes: 10 }),
    /maximum compressed size/
  );
});

test('downloadArchiveStream follows allowed GitHub redirects and blocks untrusted hosts', async () => {
  const seen = [];
  const fakeGet = (url, _opts, cb) => {
    seen.push(url);
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => req;
    queueMicrotask(() => {
      if (url.startsWith('https://github.com/')) {
        const res = new EventEmitter();
        res.statusCode = 302;
        res.headers = { location: 'https://codeload.github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/tar.gz/refs/tags/v2.1.1' };
        res.destroy = () => {};
        cb(res);
      } else {
        const res = Readable.from([Buffer.from('ok')]);
        res.statusCode = 200;
        res.headers = {};
        res.setTimeout = () => res;
        cb(res);
      }
    });
    return req;
  };
  const stream = await downloadArchiveStream(
    'https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/archive/refs/tags/v2.1.1.tar.gz',
    { get: fakeGet }
  );
  assert.equal(seen.length, 2);
  stream.destroy();

  const evilGet = (_url, _opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => req;
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 302;
      res.headers = { location: 'https://evil.example/malicious.tar.gz' };
      res.destroy = () => {};
      cb(res);
    });
    return req;
  };
  await assert.rejects(
    () => downloadArchiveStream('https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/archive/refs/tags/v2.1.1.tar.gz', { get: evilGet }),
    /Blocked archive host/
  );
});

test('createUpdateInstaller overlays files safely, preserves .git, transforms Windows hooks, and deduplicates calls', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-installer-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const installDir = join(dir, 'plugin');
  const runtimeDir = join(dir, 'runtime');
  const launcherPath = join(runtimeDir, 'desktop-launcher.json');
  const nodePathFile = join(runtimeDir, 'node-path');
  mkdirSync(join(installDir, '.git'), { recursive: true });
  writeFileSync(join(installDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(installDir, 'plugin.json'), JSON.stringify({ name: 'gemini-chan', version: '2.1.0' }));

  const archive = makeReleaseArchive('2.1.1');
  let downloads = 0;
  let releaseDownload;
  const available = {
    version: '2.1.1',
    releaseUrl: 'https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/releases/tag/v2.1.1'
  };

  const installer = createUpdateInstaller({
    installDir,
    currentVersion: '2.1.0',
    stagingParent: runtimeDir,
    launcherPath,
    nodePathFile,
    platform: 'darwin',
    readAvailable: () => available,
    download: async url => {
      downloads++;
      assert.equal(url, 'https://github.com/OrangeOrcaDraws/gemini-chan-antigravity-pet/archive/refs/tags/v2.1.1.tar.gz');
      await new Promise(resolve => { releaseDownload = resolve; });
      return Readable.from([archive]);
    }
  });

  assert.equal(installer.status(), null);
  const first = installer.install('2.1.1');
  const second = installer.install('2.1.1');
  assert.deepEqual(installer.status(), { status: 'updating', version: '2.1.1' });
  releaseDownload();
  assert.deepEqual(await first, { status: 'installed', version: '2.1.1' });
  assert.deepEqual(await second, { status: 'installed', version: '2.1.1' });
  assert.equal(downloads, 1);
  assert.deepEqual(installer.status(), { status: 'installed', version: '2.1.1' });

  // Verify installed files, preserved .git, desktop launcher pointing to installDir/desktop, and cleaned staging dir
  assert.equal(JSON.parse(readFileSync(join(installDir, 'plugin.json'), 'utf8')).version, '2.1.1');
  assert.equal(readFileSync(join(installDir, 'sidecars/gemini_chan/main.mjs'), 'utf8'), "export const version = '2.1.1';\n");
  assert.equal(readFileSync(join(installDir, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  assert.equal(JSON.parse(readFileSync(launcherPath, 'utf8')).desktopDir, join(installDir, 'desktop'));
  assert.equal(readFileSync(join(installDir, 'hooks.json'), 'utf8'), '{"hooks":[{"command":"./scripts/run-hook.sh"}]}\n');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(installDir, 'scripts/run-hook.sh')).mode & 0o777, 0o755);
  }
  assert.equal(existsSync(join(runtimeDir, 'update-install.lock')), false);

  // Separate installer instance sees updated disk version automatically
  const secondPane = createUpdateInstaller({ installDir, currentVersion: '2.1.0', stagingParent: runtimeDir });
  assert.deepEqual(secondPane.status(), { status: 'installed', version: '2.1.1' });

  // Windows path transforms hooks.json and invokes onBeforeApply
  const winInstallDir = join(dir, 'win-plugin');
  mkdirSync(winInstallDir, { recursive: true });
  writeFileSync(join(winInstallDir, 'plugin.json'), JSON.stringify({ name: 'gemini-chan', version: '2.1.0' }));
  let stoppedDesktop = false;
  const winInstaller = createUpdateInstaller({
    installDir: winInstallDir,
    currentVersion: '2.1.0',
    stagingParent: runtimeDir,
    launcherPath: join(runtimeDir, 'win-launcher.json'),
    nodePathFile: join(runtimeDir, 'win-node-path'),
    platform: 'win32',
    readAvailable: () => available,
    download: async () => Readable.from([archive]),
    onBeforeApply: async () => { stoppedDesktop = true; }
  });
  assert.deepEqual(await winInstaller.install('2.1.1'), { status: 'installed', version: '2.1.1' });
  assert.equal(stoppedDesktop, true);
  assert.equal(readFileSync(join(winInstallDir, 'hooks.json'), 'utf8'), '{"hooks":[{"command":"node ./scripts/hook-bridge.mjs"}]}\n');

  // Manifest mismatch aborts without modifying existing plugin.json
  const badInstallDir = join(dir, 'bad-plugin');
  mkdirSync(badInstallDir, { recursive: true });
  writeFileSync(join(badInstallDir, 'plugin.json'), JSON.stringify({ name: 'gemini-chan', version: '2.1.0' }));
  const badInstaller = createUpdateInstaller({
    installDir: badInstallDir,
    currentVersion: '2.1.0',
    stagingParent: runtimeDir,
    readAvailable: () => available,
    download: async () => Readable.from([makeReleaseArchive('9.9.9')])
  });
  assert.deepEqual(await badInstaller.install('2.1.1'), { status: 'failed', version: '2.1.1' });
  assert.equal(JSON.parse(readFileSync(join(badInstallDir, 'plugin.json'), 'utf8')).version, '2.1.0');
});
