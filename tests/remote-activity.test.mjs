import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAntigravityAdapter } from '../desktop/adapters/antigravity.mjs';
import { isAllowedAddress } from '../scripts/activity-relay.mjs';
import { defaultRemoteActivityUrl, readUnifiedConfig, setUnifiedConfig } from '../scripts/runtime-paths.mjs';

test('isAllowedAddress permits local, LAN, and Tailscale ranges and rejects public IPs', () => {
  assert.equal(isAllowedAddress('127.0.0.1'), true);
  assert.equal(isAllowedAddress('::1'), true);
  assert.equal(isAllowedAddress('::ffff:100.86.37.56'), true);
  assert.equal(isAllowedAddress('100.64.0.1'), true);
  assert.equal(isAllowedAddress('100.127.255.254'), true);
  assert.equal(isAllowedAddress('192.168.0.10'), true);
  assert.equal(isAllowedAddress('10.0.0.5'), true);
  assert.equal(isAllowedAddress('172.16.0.1'), true);
  assert.equal(isAllowedAddress('fd7a:115c:a1e0::bd4b:2539'), true);
  assert.equal(isAllowedAddress('8.8.8.8'), false);
  assert.equal(isAllowedAddress('1.1.1.1'), false);
  assert.equal(isAllowedAddress('100.128.0.1'), false);
  assert.equal(isAllowedAddress(''), false);
});

test('runtime-paths normalizes and persists activitySource and remoteActivityUrl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chan-remote-'));
  const configPath = join(dir, 'unified-config.json');
  try {
    const initial = readUnifiedConfig(configPath);
    assert.equal(initial.activitySource, 'local');
    assert.equal(initial.remoteActivityUrl, defaultRemoteActivityUrl);

    assert.equal(setUnifiedConfig({ activitySource: 'remote' }, configPath), true);
    assert.equal(readUnifiedConfig(configPath).activitySource, 'remote');

    assert.equal(setUnifiedConfig({ activitySource: 'invalid' }, configPath), false);
    assert.equal(setUnifiedConfig({ remoteActivityUrl: 'http://100.86.37.56:18765/status' }, configPath), true);
    assert.equal(readUnifiedConfig(configPath).remoteActivityUrl, 'http://100.86.37.56:18765/status');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity adapter transitions thinking -> done -> idle in remote mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chan-adapter-'));
  let now = 1_000_000;
  let running = true;
  const character = {
    actions: [
      { id: 'idle', group: 'vibe' },
      { id: 'thinking', group: 'work' },
      { id: 'done', group: 'reaction', oneShot: true }
    ],
    quotes: { idle: ['...'], thinking: ['...'], done: ['...'] }
  };
  const adapter = createAntigravityAdapter(character, {
    stateFile: join(dir, 'state.json'),
    quotaFile: join(dir, 'quota.json'),
    refreshFile: join(dir, 'refresh.json'),
    contextFile: join(dir, 'context.json'),
    readContext: () => null,
    clock: () => now,
    remotePollMs: 60_000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, running, runningCount: running ? 1 : 0, updatedAt: now })
    })
  });
  try {
    adapter.setActivitySource('remote', 'http://hol-15miko2:18765/status');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(adapter.snapshot().state, 'thinking');

    running = false;
    now += 2000;
    adapter.setActivitySource('remote', 'http://hol-15miko2:18765/status?2');
    await new Promise(resolve => setTimeout(resolve, 20));
    const doneSnap = adapter.snapshot();
    assert.equal(doneSnap.state, 'done');
    assert.equal(doneSnap.event, 'Stop');
    assert.ok(doneSnap.eventId);
    assert.ok(typeof doneSnap.hookOneShotToken === 'string' && doneSnap.hookOneShotToken.startsWith('remote-done:'));
    assert.ok(doneSnap.bubbleEvents.some(item => item.id === 'done'));

    assert.equal(adapter.finishOneShot(doneSnap.hookOneShotToken), true);
    assert.equal(adapter.snapshot().state, 'idle');
  } finally {
    adapter.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
