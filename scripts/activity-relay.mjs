import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = 18765;
const DEFAULT_HOST = '0.0.0.0';
const CACHE_TTL_MS = 500;
const REQUEST_TIMEOUT_MS = 2500;

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

export function isAllowedAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress) return false;
  let ip = remoteAddress.trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') return true;
  if (ip.startsWith('fd7a:115c:a1e0:')) return true;
  const v4 = parseIpv4(ip);
  if (v4 === null) return false;
  const first = v4 >>> 24;
  const second = (v4 >>> 16) & 0xff;
  if (first === 127) return true; // 127.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 (Tailscale)
  return false;
}

function listDaemonCandidates(daemonDir = join(homedir(), '.gemini', 'antigravity', 'daemon')) {
  let entries = [];
  try {
    entries = readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const fullPath = join(daemonDir, entry.name);
    try {
      const mtimeMs = statSync(fullPath).mtimeMs;
      const data = JSON.parse(readFileSync(fullPath, 'utf8'));
      const httpPort = Number(data?.httpPort);
      const csrfToken = typeof data?.csrfToken === 'string' ? data.csrfToken : '';
      if (Number.isInteger(httpPort) && httpPort > 0 && csrfToken) {
        files.push({ fullPath, mtimeMs, httpPort, csrfToken });
      }
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

async function fetchRunningCount(candidate, fetchImpl) {
  const res = await fetchImpl(`http://127.0.0.1:${candidate.httpPort}/product.v1.ConversationService/ListConversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': candidate.csrfToken
    },
    body: '{"pageSize":20,"includeArchived":false}',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const conversations = Array.isArray(data?.conversations) ? data.conversations : [];
  let runningCount = 0;
  for (const conv of conversations) {
    if (conv?.state?.runState === 'RUN_STATE_RUNNING') runningCount++;
  }
  return runningCount;
}

export function createActivityPoller({
  daemonDir = join(homedir(), '.gemini', 'antigravity', 'daemon'),
  fetchImpl = globalThis.fetch,
  clock = Date.now
} = {}) {
  let lastCandidate = null;
  let cached = null;
  let cachedAt = 0;

  return async function queryLocalLanguageServer() {
    const now = clock();
    if (cached && now - cachedAt < CACHE_TTL_MS) return cached;

    if (lastCandidate) {
      try {
        const runningCount = await fetchRunningCount(lastCandidate, fetchImpl);
        cached = { ok: true, running: runningCount > 0, runningCount, updatedAt: now };
        cachedAt = now;
        return cached;
      } catch {
        lastCandidate = null;
      }
    }

    for (const candidate of listDaemonCandidates(daemonDir)) {
      try {
        const runningCount = await fetchRunningCount(candidate, fetchImpl);
        lastCandidate = candidate;
        cached = { ok: true, running: runningCount > 0, runningCount, updatedAt: now };
        cachedAt = now;
        return cached;
      } catch {}
    }

    cached = { ok: false, running: false, runningCount: 0, updatedAt: now };
    cachedAt = now;
    return cached;
  };
}

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let port = Number(env.GEMINI_CHAN_RELAY_PORT) || DEFAULT_PORT;
  let host = env.GEMINI_CHAN_RELAY_HOST || DEFAULT_HOST;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]) || port;
    else if (argv[i] === '--host' && argv[i + 1]) host = argv[++i];
  }
  return { port, host };
}

export function startRelayServer({ port = DEFAULT_PORT, host = DEFAULT_HOST, poller = createActivityPoller() } = {}) {
  const server = createServer(async (req, res) => {
    if (!isAllowedAddress(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end('{"error":"Forbidden"}');
      return;
    }
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && (urlPath === '/status' || urlPath === '/health')) {
      const result = await poller();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"Not Found"}');
  });
  server.listen(port, host);
  return server;
}

const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectCli) {
  const { port, host } = parseArgs();
  const server = startRelayServer({ port, host });
  server.on('listening', () => {
    console.log(`gemini-chan activity relay listening on http://${host}:${port}/status`);
  });
}
