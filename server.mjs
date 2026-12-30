import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { completion, errorBody, sseBody } from './openai.mjs';
import { flatten, localTitle } from './prompt.mjs';
import { TeleAgent } from './teleagent.mjs';
import { readTeleAgentQuota } from './quota.mjs';

export const BRIDGE_FILE = join(homedir(), '.config', 'cut', 'bridge.json');

export function readBridgeConfig(file = BRIDGE_FILE) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Number.isInteger(data?.port) || typeof data?.key !== 'string' || !data.key) {
    throw new Error('Invalid cut bridge.json');
  }
  return data;
}

// First-run setup on platforms without install.sh (e.g. Windows / Linux npm start).
export function ensureBridgeConfig(file = BRIDGE_FILE) {
  try {
    return readBridgeConfig(file);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  const cfg = {
    port: Number(process.env.CUT_PORT) || 38765,
    key: crypto.randomBytes(32).toString('hex'),
  };
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, JSON.stringify(cfg) + '\n', { mode: 0o600, flag: 'wx' });
  } catch {
    /* Another process created it concurrently; read below. */
  }
  return readBridgeConfig(file);
}

export function startBridge({ port, key, agent = new TeleAgent(), host = '127.0.0.1' }) {
  let lastModels = [];
  let refreshing;
  let modelsUntil = 0;
  try {
    const cached = JSON.parse(
      fs.readFileSync(join(homedir(), '.config', 'cut', 'models.json'), 'utf8'),
    )?.models;
    if (Array.isArray(cached)) lastModels = cached;
  } catch {
    /* Live model list refreshes lastModels. */
  }
  const readBody = async (req, limit = 16 * 1024 * 1024) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    }
    return JSON.parse(body || '{}');
  };
  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      const body = JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? String(v) : v));
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
    };
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname === '/health') return send(200, { ok: true });
    if (req.headers.authorization !== `Bearer ${key}`) {
      return send(401, errorBody('Invalid API key', 'authentication_error'));
    }
    try {
      if (url.pathname === '/v1/doctor') {
        const info = await agent.doctor();
        return send(200, info);
      }
      if ((url.pathname === '/v1/quota' || url.pathname === '/v1/usage') && req.method === 'GET') {
        const q = readTeleAgentQuota();
        let account = '';
        if (typeof agent.accountLabel === 'function') {
          account = await Promise.race([
            Promise.resolve(agent.accountLabel()).catch(() => ''),
            new Promise((r) => setTimeout(() => r(''), 5000)),
          ]).catch(() => '');
        }
        return send(q.ok ? 200 : 404, account ? { ...q, account } : q);
      }
      if (url.pathname === '/v1/sessions' && req.method === 'GET') {
        return send(200, await agent.listSessions());
      }
      if (url.pathname === '/v1/sessions/delete' && req.method === 'POST') {
        const body = await readBody(req, 256 * 1024);
        const hasTitles =
          Array.isArray(body.titles) && body.titles.some((t) => typeof t === 'string' && t.trim());
        const hasIds =
          Array.isArray(body.sessionIds) && body.sessionIds.some((s) => typeof s === 'string' && s.trim());
        if (!hasTitles && !hasIds) {
          return send(
            400,
            errorBody(
              'a non-empty titles or sessionIds array of explicit targets is required; batch deletion is disabled',
              'invalid_request_error',
            ),
          );
        }
        return send(200, await agent.deleteSessions({ titles: body.titles, sessionIds: body.sessionIds }));
      }
      if (url.pathname === '/v1/models') {
        try {
          if (Date.now() >= modelsUntil || url.searchParams.get('refresh') === '1') {
            refreshing ??= agent
              .listModels()
              .then((live) => {
                if (live?.length) {
                  lastModels = live;
                  modelsUntil = Date.now() + 60000;
                }
              })
              .finally(() => {
                refreshing = undefined;
              });
            await refreshing;
          }
        } catch (e) {
          if (!lastModels.length) throw e;
        }
        return send(200, {
          object: 'list',
          data: lastModels.map((m) => ({
            ...m,
            object: 'model',
            created: 0,
            owned_by: 'cut',
          })),
        });
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        const parsed = await readBody(req);
        const rawId = String(parsed.model || 'chat-flagship').replace(/^cut\//, '');
        const found = lastModels.find((m) => m.id === rawId);
        const model = found
          ? { id: found.id, name: found.name }
          : rawId === 'teleagent'
            ? null
            : { id: rawId, name: '' };
        const local = localTitle(parsed);
        const prompt = local || flatten(parsed);
        const label = parsed.model || rawId;
        const ac = new AbortController();
        req.on('aborted', () => ac.abort());
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        // Await the reply before writing headers so failures return real HTTP error statuses.
        const text = local
          ? prompt
          : await agent.ask(prompt, { model, signal: ac.signal }).then((r) => r.text);
        if (parsed.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          });
          return res.end(sseBody(label, text, parsed.stream_options?.include_usage === true));
        }
        return send(200, completion(label, text));
      }
      return send(404, errorBody('Not found', 'invalid_request_error'));
    } catch (e) {
      if (!res.headersSent) {
        const status = e?.status || (e?.name === 'AbortError' ? 499 : 422);
        // UniFFI DriverError messages are bare tags like "DriverError.Protocol"; the actionable
        // detail lives in inner.reason. Surface it so clients see the real cause.
        const detail = e?.inner?.reason ? `${e?.message}: ${e.inner.reason}` : (e?.message ?? e);
        send(status, errorBody(detail, status >= 500 ? 'server_error' : 'invalid_request_error'));
      } else res.end();
    }
  });
  const listenOnce = () =>
    new Promise((resolve, reject) => {
      const onErr = (e) => {
        server.off('listening', onOk);
        reject(e);
      };
      const onOk = () => {
        server.off('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, host);
    });
  return {
    server,
    async listen({ retries = 20 } = {}) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await listenOnce();
        } catch (e) {
          if (e?.code !== 'EADDRINUSE' || attempt >= retries) throw e;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    },
    async close() {
      server.closeAllConnections?.();
      server.close();
      await agent.close?.();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cfg = ensureBridgeConfig(process.env.CUT_BRIDGE_FILE || BRIDGE_FILE);
  const bridge = startBridge(cfg);
  await bridge.listen();
  console.log(`cut bridge listening on http://127.0.0.1:${bridge.server.address().port}`);
  bridge.server.on('error', (err) => {
    console.error(err.message);
    process.exit(1);
  });
  const ppid = process.ppid;
  const wd = setInterval(() => {
    let parentGone = process.ppid !== ppid;
    if (!parentGone) {
      try {
        process.kill(ppid, 0);
      } catch (e) {
        if (e?.code === 'ESRCH') parentGone = true;
      }
    }
    if (parentGone) bridge.close().then(() => process.exit(0));
  }, 1500);
  wd.unref();
  process.on('SIGTERM', () => bridge.close().then(() => process.exit(0)));
  process.on('SIGINT', () => bridge.close().then(() => process.exit(0)));
}
