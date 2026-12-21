import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('remote mode ignores local hook, parallel duet, and sidecar poseFile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chan-remote-iso-'));
  const now = 2_000_000;
  const stateFile = join(dir, 'state.json');
  const poseFile = join(dir, 'sidecar-pose.json');
  writeFileSync(stateFile, JSON.stringify({
    latestConversationId: 'conv-local',
    sessions: {
      'conv-local': {
        conversationId: 'conv-local',
        event: 'PreToolUse',
        state: 'coding',
        tool: 'edit_file',
        mainConversation: false,
        updatedAt: now
      }
    },
    parallelDuet: { active: true, startedAt: now, until: now + 60_000 }
  }));
  writeFileSync(poseFile, JSON.stringify({
    actionId: 'coding',
    characterId: 'gemini',
    at: now
  }));
  const character = {
    characterId: 'gemini',
    actions: [
      { id: 'idle', group: 'vibe' },
      { id: 'thinking', group: 'work' },
      { id: 'coding', group: 'work' },
      { id: 'done', group: 'reaction', oneShot: true }
    ],
    quotes: { idle: ['...'], thinking: ['...'], coding: ['...'], done: ['...'] }
  };
  const adapter = createAntigravityAdapter(character, {
    stateFile,
    poseFile,
    quotaFile: join(dir, 'quota.json'),
    refreshFile: join(dir, 'refresh.json'),
    contextFile: join(dir, 'context.json'),
    readContext: () => null,
    clock: () => now,
    remotePollMs: 60_000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, running: false, runningCount: 0, updatedAt: now })
    })
  });
  let receivedArgs;
  try {
    adapter.setActivitySource('remote', 'http://hol-15miko2:18765/status');
    await new Promise(resolve => setTimeout(resolve, 20));
    const snap = adapter.snapshot(false, 'gemini:5h', true, false, (...args) => {
      receivedArgs = args;
      return character;
    });
    assert.deepEqual(receivedArgs, [null, null, 'remote']);
    assert.equal(snap.conversationId, 'remote');
    assert.equal(snap.pose, 'idle');
    assert.equal(snap.duetChildConversation, false);
    assert.equal(snap.parallelDuet, null);
    assert.equal(snap.duetInferredConversation, false);
    assert.equal(snap.duetInferredWork, false);
  } finally {
    adapter.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setPaused stops remote polling while paused and resumes on unpause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chan-remote-pause-'));
  const now = 3_000_000;
  let calls = 0;
  let running = false;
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
    remotePollMs: 25,
    fetchImpl: async () => {
      calls++;
      return {
        ok: true,
        json: async () => ({ ok: true, running, runningCount: running ? 1 : 0, updatedAt: now })
      };
    }
  });
  try {
    adapter.setActivitySource('remote', 'http://hol-15miko2:18765/status');
    await new Promise(resolve => setTimeout(resolve, 60));
    const beforePause = calls;
    assert.ok(beforePause >= 2);

    adapter.setPaused(true);
    const pausedCalls = calls;
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(calls, pausedCalls);

    running = true;
    adapter.setPaused(false);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.ok(calls > pausedCalls);
    assert.equal(adapter.snapshot().state, 'thinking');
  } finally {
    adapter.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
