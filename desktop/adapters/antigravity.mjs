import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join } from 'node:path';
import { createPoseScheduler, isWorkRecovering, isWorkPhase, leasedWork, workRotation } from '../../scripts/pose-scheduler.mjs';
import { createContextEngine } from '../../scripts/context-engine.mjs';
import {
  contextSnapshotPath, customQuotesPath, defaultRemoteActivityUrl, hookStatePath, isConversationId, quotaRefreshPath, quotaSnapshotPath,
  readActiveConversation, readContextSnapshot, readConversationAppData, readHookState, readJson, readParallelDuet, writeJson
} from '../../scripts/runtime-paths.mjs';
import { createHookOneShots, createIdleCycle } from '../../sidecars/gemini_chan/idle.mjs';
import { boundQuotaTier, exhaustedQuotaFamilies, freshQuota, quotaPool } from '../../sidecars/gemini_chan/quota.mjs';
import { createQuotePicker } from '../../sidecars/gemini_chan/quotes.mjs';
import { trackQuotaStep } from '../quota.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const characterPack = {
  name: 'Gemini-chan',
  actionsPath: join(root, 'sidecars/gemini_chan/actions.json'),
  quotesPath: join(root, 'sidecars/gemini_chan/quotes.json'),
  localizedQuotesPaths: Object.fromEntries(['zh', 'zh-TW', 'ja', 'ko', 'id'].map(language => [
    language, join(root, 'sidecars/gemini_chan', 'quotes-' + language + '.json')
  ])),
  framesDir: join(root, 'assets/states'),
  logoPath: join(root, 'assets/logo.png'),
  customQuotesPath
};

export function createAntigravityAdapter(character, {
  stateFile = hookStatePath, quotaFile = quotaSnapshotPath, refreshFile = quotaRefreshPath,
  clock = Date.now, random = Math.random, activeConversationFile = join(dirname(stateFile), 'active-conversation.json'),
  contextFile = contextSnapshotPath, poseFile = join(dirname(stateFile), 'sidecar-pose.json'),
  readContext,
  fetchImpl = globalThis.fetch,
  remotePollMs = 1500
} = {}) {
  const contextEngine = createContextEngine({ clock });

  function contextFor(hook, now) {
    if (readContext) return readContext(undefined, hook?.contextActivity);
    const activeHook = isConversationId(hook?.conversationId) ? hook : hook?.contextActivity;
    const foreground = readActiveConversation(activeConversationFile, undefined, now);
    const id = foreground !== undefined ? foreground : readActiveConversation(activeConversationFile, activeHook, now);
    const activity = activeHook?.eventId ?? activeHook?.updatedAt;
    const shared = readContextSnapshot(contextFile, now);
    const snapshotHost = typeof shared?.appDataDir === 'string' && isAbsolute(shared.appDataDir)
      ? shared.appDataDir : undefined;
    const hookHost = typeof activeHook?.appDataDir === 'string' && isAbsolute(activeHook.appDataDir) &&
      (!id || activeHook.conversationId === id) ? activeHook.appDataDir : undefined;
    const activeHost = readConversationAppData(activeConversationFile);
    const appDataDir = foreground !== undefined ? (activeHost ?? hookHost) : (hookHost ?? activeHost);
    const target = contextEngine.select(id, appDataDir ?? snapshotHost, activity);
    if (shared && shared.context.conversationId === target.id && shared.appDataDir === target.appDataDir &&
        shared.activity === activity) return shared.context;
    return contextEngine.read(target, activity);
  }

  const idleState = createIdleCycle(character.actions, random);
  const hookOneShots = createHookOneShots();
  let schedulePose = createPoseScheduler();
  let previousConversation;
  let activityAt = clock();
  let lastWorkAt = 0;
  let quotaBaseline;
  let activitySource = 'local';
  let remoteUrl = defaultRemoteActivityUrl;
  let remotePaused = false;
  let remoteTimer = null;
  let remoteInFlight = false;
  let remoteRunning = false;
  let remoteDoneUntil = 0;
  let remoteLastActivityAt = 0;
  let remoteEventId;
  let remoteEventAt = 0;
  let remoteDoneToken;
  let remoteBubbleEvents = [];
  let remoteTurnId;

  async function pollRemote() {
    if (remoteInFlight || activitySource !== 'remote') return;
    remoteInFlight = true;
    try {
      const res = await fetchImpl(remoteUrl, { signal: AbortSignal.timeout(2000) });
      if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
      const data = await res.json();
      if (data?.ok === true && typeof data.running === 'boolean') {
        const now = clock();
        if (!remoteRunning && data.running) {
          remoteEventId = randomUUID();
          remoteEventAt = now;
          remoteTurnId = remoteEventId;
          remoteDoneUntil = 0;
          remoteDoneToken = undefined;
          remoteBubbleEvents = [{ id: 'thinking', eventId: remoteEventId + ':start', until: now + 6000, turnId: remoteTurnId }];
        } else if (remoteRunning && !data.running) {
          remoteEventId = randomUUID();
          remoteEventAt = now;
          remoteDoneUntil = now + 6000;
          remoteDoneToken = 'remote-done:' + remoteEventId;
          remoteTurnId = undefined;
          remoteBubbleEvents = [{ id: 'done', eventId: remoteEventId, until: now + 6000 }];
        }
        remoteRunning = data.running;
        if (remoteRunning) remoteLastActivityAt = now;
      } else {
        remoteRunning = false;
      }
    } catch {
      remoteRunning = false;
    } finally {
      remoteInFlight = false;
    }
  }

  function syncRemoteTimer() {
    clearInterval(remoteTimer);
    remoteTimer = null;
    if (activitySource === 'remote' && !remotePaused) {
      void pollRemote();
      remoteTimer = setInterval(() => void pollRemote(), remotePollMs);
      remoteTimer.unref?.();
    }
  }

  function setActivitySource(mode, url) {
    const nextMode = mode === 'remote' ? 'remote' : 'local';
    const nextUrl = typeof url === 'string' && url.trim() ? url.trim() : defaultRemoteActivityUrl;
    if (activitySource === nextMode && remoteUrl === nextUrl && (nextMode === 'local' || remotePaused || remoteTimer)) return;
    activitySource = nextMode;
    remoteUrl = nextUrl;
    syncRemoteTimer();
    if (activitySource === 'local') {
      remoteRunning = false;
      remoteDoneUntil = 0;
      remoteEventId = undefined;
      remoteEventAt = 0;
      remoteDoneToken = undefined;
      remoteBubbleEvents = [];
      remoteTurnId = undefined;
    }
  }

  let rotation;
  let actionIds = new Set();
  let pickers;
  function setCharacter(pack) {
    character = pack;
    pickers = Object.fromEntries(Object.entries(pack.quoteBooks ?? { en: pack.quotes })
      .map(([language, quotes]) => [language, createQuotePicker(quotes, random)]));
    schedulePose = createPoseScheduler();
    setActions(pack.actions, pack.variants);
  }
  function setActions(actions, variants = []) {
    idleState.setActions(actions);
    actionIds = new Set([...actions, ...variants].map(action => action.id));
    rotation = character.characterId ? workRotation(character.characterId, [...actions, ...variants]) : undefined;
  }
  setCharacter(character);
  return {
    followLabel: 'Auto · Follow Antigravity',
    idleAction: 'idle',
    setActions, setCharacter,
    setActivitySource,
    setPaused(paused) {
      const next = Boolean(paused);
      if (remotePaused === next) return;
      remotePaused = next;
      syncRemoteTimer();
    },
    stop() {
      clearInterval(remoteTimer);
      remoteTimer = null;
    },
    petAction: 'petting',
    pickQuote: (id, ambient, language) => (pickers[language] ?? pickers.en)(id, ambient),
    interact() { activityAt = clock(); },
    finishOneShot(token) {
      if (token && token === remoteDoneToken) {
        remoteDoneUntil = 0;
        remoteDoneToken = undefined;
        return true;
      }
      return hookOneShots.finish(token);
    },
    coverPose() { schedulePose('idle', clock(), { covered: true }); },
    refreshQuotas() {
      writeJson(refreshFile, { id: randomUUID(), requestedAt: clock() });
    },
    snapshot(ambientChatter, quotaSelection = 'gemini:5h', showContext = true, covered = false, resolvePack) {
      const now = clock();
      const foreground = readActiveConversation(activeConversationFile, undefined, now);
      const hook = readHookState(stateFile, activeConversationFile, now, foreground);
      const conversationId = foreground === undefined ? hook?.conversationId : foreground;
      if (conversationId !== previousConversation) {
        previousConversation = conversationId;
        lastWorkAt = 0;
        schedulePose = createPoseScheduler();
      }
      const isRemote = activitySource === 'remote';
      const context = !isRemote && (showContext || resolvePack) ? contextFor(hook, now) : null;
      const pack = resolvePack?.(context, isRemote ? null : hook, isRemote ? 'remote' : conversationId);
      if (pack && pack !== character) setCharacter(pack);
      const hookWork = isRemote ? null : leasedWork(hook, now);
      const hookOneShot = isRemote ? null : hookOneShots.resolve(hook, now);
      const status = readJson(quotaFile);
      const recent = now - status?.updatedAt < 15_000 ? status : null;
      const quota = freshQuota(status?.quota, status?.quotaUpdatedAt, now);
      const { low: quotaLow, tier: quotaTier } = boundQuotaTier(quota, quotaSelection);
      const primaryPool = quotaPool(quota, quotaSelection);
      const step = trackQuotaStep(quotaBaseline, primaryPool);
      quotaBaseline = step.baseline;
      const globalBusy = !isRemote && foreground === undefined && recent?.activeCount > 0;
      const lastActivity = isRemote
        ? Math.max(activityAt, lastWorkAt, remoteLastActivityAt)
        : Math.max(activityAt, lastWorkAt, hook?.updatedAt || 0,
            foreground === undefined ? recent?.lastBusy || 0 : 0);
      let state;
      if (isRemote) {
        if (remoteRunning) state = 'thinking';
        else if (remoteDoneUntil > now) state = 'done';
        else state = idleState(now, lastActivity, ambientChatter, { quotaTier });
      } else if (hook?.errorUntil > now) state = 'error';
      else if (hookOneShot) state = hookOneShot.state;
      else if (recent?.resetUntil > now) state = 'reset_hype';
      else if (hookWork) state = hookWork;
      else if (globalBusy && !(hook?.event === 'Stop' && hook.state === 'error' && now - hook.updatedAt < 6000)) state = 'thinking';
      else {
        state = idleState(now, lastActivity, ambientChatter, { quotaTier });
      }
      const work = isWorkPhase(state) ? state : null;
      const recovering = isRemote ? false : isWorkRecovering(hook, now);
      if (work) lastWorkAt = now;
      const scheduledPose = schedulePose(state, now, { work, recovering, covered, rotation });
      let pose = scheduledPose;
      if (!isRemote && !covered && !hookOneShot && !(hook?.errorUntil > now) && poseFile) {
        const synced = readJson(poseFile);
        if (synced && typeof synced.actionId === 'string' &&
            synced.characterId === (character.characterId ?? 'gemini') &&
            Number.isFinite(synced.at) && now - synced.at >= -5000 && now - synced.at <= 15_000 &&
            actionIds.has(synced.actionId)) {
          pose = synced.actionId;
        }
      }
      return {
        state, work, hasActiveWork: Boolean((isRemote ? remoteRunning : hookWork) || work),
        conversationId: isRemote ? 'remote' : conversationId,
        pose,
        hookOneShotToken: isRemote
          ? (state === 'done' && remoteDoneUntil > now ? remoteDoneToken : undefined)
          : (state === hookOneShot?.state ? hookOneShot.token : undefined),
        errorUntil: isRemote ? undefined : hook?.errorUntil,
        resetUntil: recent?.resetUntil,
        event: isRemote ? (remoteRunning ? 'PreInvocation' : remoteDoneUntil > now ? 'Stop' : undefined) : hook?.event,
        eventId: isRemote ? remoteEventId : hook?.eventId,
        activityAt: lastActivity,
        turnId: isRemote ? (remoteRunning ? remoteTurnId : undefined) : (hookWork ? hook.turnId : undefined),
        completedTurnId: isRemote ? undefined : (hook?.until > now ? hook.completedTurnId : undefined),
        bubbleEvents: isRemote ? remoteBubbleEvents.filter(item => item.until > now) : hook?.bubbleEvents,
        activityHookAt: isRemote
          ? (remoteRunning || remoteDoneUntil > now ? remoteEventAt : undefined)
          : (hookWork || ['done', 'proud', 'spin', 'error'].includes(hook?.state) ? hook.updatedAt : undefined),
        context: showContext ? context : null,
        quota, primaryPool, quotaLow, quotaTier, recovering,
        duetChildConversation: isRemote ? false : hook?.mainConversation === false,
        parallelDuet: isRemote ? null : readParallelDuet(conversationId, now, stateFile),
        duetInferredConversation: isRemote ? false : foreground === undefined,
        duetInferredWork: isRemote ? false : (foreground === undefined && hook?.mainConversation === true && Boolean(hookWork)),
        exhaustedDuetFamilies: exhaustedQuotaFamilies(quota, now),
        quotaAlert: quotaLow ? step.alert : undefined
      };
    }
  };
}
