import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export function isConnectionRefused(e) {
  if (!e || e.name === 'AbortError' || e.name === 'TimeoutError') return false;
  const codes = [e.code, e.cause?.code].map((c) => String(c || '').toUpperCase());
  if (codes.includes('ECONNREFUSED') || codes.includes('CONNECTIONREFUSED')) return true;
  return /econnrefused|connectionrefused|unable to connect/i.test(String(e.message || ''));
}

export function resolveNodeBin() {
  if (process.env.CUT_NODE_BIN) return process.env.CUT_NODE_BIN;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['node'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const hit = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.toLowerCase().endsWith('node.exe') && fs.existsSync(s));
      if (hit) return hit;
    } catch {
      /* Fall back to standard install directory or PATH below. */
    }
    const def = join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe');
    if (fs.existsSync(def)) return def;
  }
  return 'node';
}

export function launchNodeBridge(configFile) {
  const script = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const logFile = join(dirname(configFile), 'bridge.log');
  let fd = 'ignore';
  try {
    fs.mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1024 * 1024) {
      fs.writeFileSync(logFile, '');
    }
    fd = fs.openSync(logFile, 'a');
  } catch {
    fd = 'ignore';
  }
  try {
    const child = spawn(resolveNodeBin(), [script], {
      cwd: dirname(script),
      env: { ...process.env, CUT_BRIDGE_FILE: configFile },
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    child.on?.('error', () => {});
    child.unref?.();
  } finally {
    if (typeof fd === 'number') fs.closeSync(fd);
  }
}

const run = promisify(execFile);
const ID = 'cut';
const DISPLAY_NAME = 'Computer Use TeleAgent';
const SDK = '@ai-sdk/openai-compatible';
const BASE = 'https://cut.invalid/v1';
const CONFIG_DIR = join(homedir(), '.config', 'cut');
const BRIDGE_FILE = join(CONFIG_DIR, 'bridge.json');
const CACHE_FILE = join(CONFIG_DIR, 'models.json');
const DEFAULT_MODEL = { id: 'chat-flagship', name: '旗舰', context_window: 400000, max_output_tokens: 65536 };
const FELL_BACK = Symbol.for('magpie.fellBack');

function loadCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(data?.models) && data.models.length) return data.models;
  } catch {
    /* Use default below. */
  }
  return [DEFAULT_MODEL];
}

function saveCache(file, models) {
  try {
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ models }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    /* Cache write is best-effort. */
  }
}

function modelTable(entries) {
  const out = {};
  for (const m of entries) {
    out[m.id] = {
      id: m.id,
      name: m.name || m.id,
      api: { id: m.id, url: BASE, npm: SDK },
      limit: { context: m.context_window || 400000, output: m.max_output_tokens || 65536 },
      tool_call: false,
      reasoning: false,
      attachment: false,
      modalities: { input: ['text'], output: ['text'] },
    };
  }
  return out;
}

// Magpie's plugin process never loads Cua and never touches desktop Accessibility.
// It only talks HTTP to our own cut.app bridge on 127.0.0.1.
export function createPlugin({
  fetchImpl = fetch,
  configFile = BRIDGE_FILE,
  cacheFile = CACHE_FILE,
  startApp,
  magpieTools = true,
} = {}) {
  let cached = loadCache(cacheFile);
  let wakeController = new AbortController();
  let launching = null;

  const readCfg = () => {
    try {
      return JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    fs.mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          port: Number(process.env.CUT_PORT) || 38765,
          key: crypto.randomBytes(32).toString('hex'),
        }) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
    } catch {
      /* Concurrent creation: read below. */
    }
    return JSON.parse(fs.readFileSync(configFile, 'utf8'));
  };
  const launchCutApp =
    startApp ||
    (async () => {
      if (process.platform === 'darwin') {
        // Accessibility belongs to cut.app, never to the host (Magpie) process.
        try {
          await run('/usr/bin/open', ['-g', join(homedir(), 'Applications', 'cut.app')]);
        } catch {
          throw new Error(
            'macOS bridge cut.app is not installed: run "npm run app" in the plugin directory first',
          );
        }
        return;
      }
      launchNodeBridge(configFile);
    });

  const ensureBridgeStarted = () => {
    if (!launching) {
      launching = Promise.resolve()
        .then(() => launchCutApp())
        .finally(() => {
          launching = null;
        });
    }
    return launching;
  };

  const bridgeFetch = async (path, { method = 'GET', body, signal } = {}, allowStart = false) => {
    const { port, key } = readCfg();
    const url = `http://127.0.0.1:${port}${path}`;
    const send = (sig) =>
      fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body,
        signal: sig,
        redirect: 'error',
      });
    try {
      return await send(signal);
    } catch (e) {
      if (!allowStart || !isConnectionRefused(e)) throw e;
    }
    // Connection refused means no bytes reached a local bridge; starting and retrying is safe.
    let launchErr = null;
    try {
      await ensureBridgeStarted();
    } catch (err) {
      launchErr = err;
    }
    let lastErr = null;
    for (let i = 0; i < 30; i++) {
      if (signal?.aborted) throw signal.reason || new Error('aborted');
      await new Promise((r) => setTimeout(r, 500));
      try {
        return await send(signal);
      } catch (retryErr) {
        lastErr = retryErr;
        if (!isConnectionRefused(retryErr)) throw retryErr;
      }
    }
    const why = launchErr?.message || lastErr?.message || 'connection refused';
    throw new Error(
      `无法连接本地 cut 桥接（http://127.0.0.1:${port}）：${why}。请确认桥接已启动（npm start），Windows 请确认 Node.js 在 PATH 中`,
    );
  };

  const chatFetch = async (input, init = {}) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      return Response.json({ error: { message: 'Only chat/completions is supported' } }, { status: 404 });
    }
    const signal = request.signal;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(660000), wakeController.signal]);
    try {
      const r = await bridgeFetch(
        '/v1/chat/completions',
        { method: 'POST', body: await request.arrayBuffer(), signal: timeout },
        true,
      );
      return new Response(r.body, { status: r.status, headers: r.headers });
    } catch (e) {
      return Response.json(
        { error: { message: e?.message || 'cut.app bridge unreachable', type: 'server_error' } },
        { status: 503 },
      );
    }
  };

  const callSessionsApi = async (path, method, body, signal, timeoutMs = 180000) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const r = await bridgeFetch(path, { method, body, signal: sig }, true);
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(data?.error?.message || `cut bridge HTTP ${r.status}`);
    return data;
  };

  const hooks = {
    lifecycle: {
      async dispose() {
        wakeController.abort();
      },
    },
    config(cfg) {
      cfg.provider ??= {};
      const prev = cfg.provider[ID] || {};
      cfg.provider[ID] = {
        name: DISPLAY_NAME,
        npm: SDK,
        api: BASE,
        ...prev,
        models: { ...modelTable(cached), ...(prev.models || {}) },
      };
    },
    provider: {
      id: ID,
      async models() {
        try {
          const r = await bridgeFetch('/v1/models', { signal: AbortSignal.timeout(25000) }, true);
          const data = r.ok ? await r.json() : null;
          if (!Array.isArray(data?.data) || !data.data.length) throw new Error('Bridge model list empty');
          cached = data.data;
          saveCache(cacheFile, cached);
          return modelTable(cached);
        } catch {
          const out = modelTable(cached);
          out[FELL_BACK] = true;
          return out;
        }
      },
    },
    auth: {
      provider: ID,
      single: true,
      maxConcurrency: Number(process.env.CUT_PLUGIN_MAX_CONCURRENCY) || 8,
      methods: [
        {
          type: 'api',
          keyless: true,
          label: '本机 TeleAgent（免密钥启用）',
          authorize: async () => ({ type: 'success', key: 'local' }),
        },
      ],
      loader: async () => ({ baseURL: BASE, apiKey: 'local', fetch: chatFetch }),
      usage: async (_getAuth, _provider, opts) => {
        try {
          const signal = opts?.signal
            ? AbortSignal.any([opts.signal, AbortSignal.timeout(20000)])
            : AbortSignal.timeout(20000);
          const r = await bridgeFetch('/v1/quota', { method: 'GET', signal }, true);
          const data = await r.json().catch(() => null);
          const balance = Number(data?.balance);
          if (!r.ok || !data?.ok || !Number.isFinite(balance)) {
            const msg = typeof data?.error === 'string' ? data.error : data?.error?.message || data?.error;
            throw new Error(msg || `cut bridge /v1/quota HTTP ${r.status}`);
          }
          const text =
            typeof data.balanceText === 'string' && data.balanceText
              ? data.balanceText
              : `${balance.toLocaleString('en-US', { maximumFractionDigits: 2 })} 积分`;
          return {
            kind: 'balance',
            plan: typeof data.plan === 'string' && data.plan ? data.plan : 'TeleAgent',
            user: typeof data.account === 'string' && data.account ? data.account : '本机 TeleAgent',
            balance: text,
            windows: [],
          };
        } catch (e) {
          return { error: e?.message || '读取 TeleAgent 积分失败', windows: [], signIn: 'kept' };
        }
      },
    },
  };

  if (magpieTools) {
    hooks.tool = {
      sessions: {
        description:
          'List visible TeleAgent sidebar sessions and group counts. Pure HTTP to cut.app; needs no Magpie permissions.',
        args: { type: 'object', properties: {} },
        execute: (_args, ctx) => callSessionsApi('/v1/sessions', 'GET', undefined, ctx?.abort),
      },
      delete_sessions: {
        description:
          'Delete TeleAgent sessions by explicit sessionIds and/or exact sidebar titles via the cut bridge UI automation. Pass a non-empty sessionIds and/or titles array; empty requests are rejected. Verifies the target and confirmation dialog before confirming.',
        args: {
          type: 'object',
          properties: {
            sessionIds: {
              type: 'array',
              minItems: 1,
              items: { type: 'string' },
              description: 'Explicit TeleAgent session IDs to delete.',
            },
            titles: {
              type: 'array',
              minItems: 1,
              items: { type: 'string' },
              description: 'Non-empty array of exact sidebar titles to delete.',
            },
          },
        },
        execute: (args, ctx) =>
          callSessionsApi(
            '/v1/sessions/delete',
            'POST',
            JSON.stringify({
              titles: Array.isArray(args?.titles) ? args.titles : undefined,
              sessionIds: Array.isArray(args?.sessionIds) ? args.sessionIds : undefined,
            }),
            ctx?.abort,
            600000,
          ),
      },
    };
  }
  return hooks;
}

export default async function CutPlugin(input) {
  // Magpie passes input.magpie; OpenCode 1.x tools expect zod shapes, so only advertise JSON Schema tools to Magpie.
  return createPlugin({ magpieTools: Boolean(input?.magpie) });
}
