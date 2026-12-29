// Real end-to-end tests against the live cut bridge and real TeleAgent (no mocks).
// Cleanup ONLY deletes brand-new sessions whose FIRST user message is one of this run's exact test
// prompts, addressed by explicit sessionIds. Never touches pre-existing or shared sessions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../store.mjs';

const cfgFile = process.env.CUT_BRIDGE_FILE || join(homedir(), '.config', 'cut', 'bridge.json');
const { port, key } = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
const bridge = `http://127.0.0.1:${port}`;
const H = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();
const norm = (s) =>
  String(s ?? '')
    .replace(/\ufeff/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();

const store = new SessionStore();
const allTestPrompts = [];
const testStartMs = Date.now();
const track = (prompts) => {
  allTestPrompts.push(...prompts);
  return prompts;
};

function ownTestSessionIds() {
  const wantSet = new Set(allTestPrompts.map(norm));
  if (!wantSet.size) return [];
  const rows = store.db
    .prepare(
      `SELECT m.id AS mid, m.session_id AS sid FROM message m
       WHERE m.time_created >= ? AND json_extract(m.data, '$.role') = 'user'
         AND NOT EXISTS (
           SELECT 1 FROM message m2 WHERE m2.session_id = m.session_id
             AND json_extract(m2.data, '$.role') = 'user'
             AND (m2.time_created < m.time_created OR (m2.time_created = m.time_created AND m2.rowid < m.rowid))
         )
       ORDER BY m.time_created ASC`,
    )
    .all(testStartMs - 10000);
  const partStmt = store.db.prepare(
    "SELECT data FROM part WHERE message_id = ? AND json_extract(data, '$.type') = 'text'",
  );
  const ids = new Set();
  for (const r of rows) {
    const texts = partStmt
      .all(r.mid)
      .map((p) => {
        try {
          return norm(JSON.parse(p.data)?.text);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (texts.some((t) => wantSet.has(t) || allTestPrompts.some((p) => t.endsWith(norm(p))))) {
      ids.add(r.sid);
    }
  }
  return [...ids].filter((id) => store.hasSession(id));
}

async function rawCall(path, method = 'GET', body, timeoutMs = 300000, signal) {
  return fetch(bridge + path, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  });
}

async function bcall(path, method = 'GET', body, timeoutMs = 300000, signal) {
  const r = await rawCall(path, method, body, timeoutMs, signal);
  const text = await r.text();
  if (!r.ok)
    throw Object.assign(new Error(`${method} ${path} -> HTTP ${r.status}: ${text.slice(0, 300)}`), {
      status: r.status,
    });
  return JSON.parse(text);
}

async function findSessionIds(prompts, sinceMs, expectedCount, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let ids = [];
  while (true) {
    ids = store.sessionIdsForPrompts(prompts, { sinceMs });
    if (ids.length === expectedCount || Date.now() >= deadline) return ids;
    await sleep(400);
  }
}

async function cleanupIds(ids, label) {
  const list = [...new Set(ids)].filter(Boolean).filter((id) => store.hasSession(id));
  if (!list.length) return;
  const r = await bcall('/v1/sessions/delete', 'POST', { sessionIds: list }, 180000);
  const remaining = list.filter((id) => store.hasSession(id));
  if (remaining.length || r.failed.length) {
    await sleep(1500);
    const stillThere = remaining.filter((id) => store.hasSession(id));
    if (stillThere.length) {
      await bcall('/v1/sessions/delete', 'POST', { sessionIds: stillThere }, 180000).catch(() => null);
      await sleep(500);
    }
  }
  for (const id of list) assert.equal(store.hasSession(id), false, `${label}: session ${id} still in DB`);
  console.log(`  cleaned ${list.length} test session(s) by explicit sessionIds`);
}

async function ensureBridge() {
  try {
    await bcall('/health', 'GET', undefined, 3000);
  } catch {
    if (process.platform === 'darwin')
      execFileSync('/usr/bin/open', ['-g', join(homedir(), 'Applications', 'cut.app')]);
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      try {
        await bcall('/health', 'GET', undefined, 3000);
        return;
      } catch {}
    }
    throw new Error('cut bridge is not reachable');
  }
}

try {
  await ensureBridge();
  const doctor = await bcall('/v1/doctor');
  const slotLimit = doctor.maxConcurrent || 3;
  console.log('Bridge ready:', doctor.windowTitle, 'maxConcurrent slots =', slotLimit);

  const models = (await bcall('/v1/models')).data || [];
  assert.ok(models.length > 0);
  const modelId = models.some((m) => m.id === 'chat-flash') ? 'chat-flash' : models[0].id;
  console.log(`Live models (${models.length}), test model = ${modelId}`);

  // 0. Deletion safety guards.
  for (const bad of [{}, { titles: [] }, { sessionIds: [] }, { titles: ['  '] }, { sessionIds: [' '] }]) {
    const r = await rawCall('/v1/sessions/delete', 'POST', bad);
    assert.equal(r.status, 400, `expected HTTP 400 for ${JSON.stringify(bad)}, got ${r.status}`);
  }
  const ghost = await bcall('/v1/sessions/delete', 'POST', { sessionIds: ['ses_nonexistent_cut_guard'] });
  assert.equal(ghost.deleted.length, 0);
  assert.equal(ghost.failed.length, 1);
  console.log('PASS 0. Batch deletion rejected (HTTP 400); unknown sessionId deletes nothing');

  // 1. Single JSON chat + Markdown retention.
  const s1Tag = `CUT_ONE_${runTag}`;
  const [p1] = track([
    `First line output ONLY the exact token ${s1Tag}. Second line output **md_${s1Tag}** using double asterisks. Do not use tools.`,
  ]);
  const s1Ms = Date.now();
  const j1 = await bcall('/v1/chat/completions', 'POST', {
    model: modelId,
    messages: [{ role: 'user', content: p1 }],
  });
  assert.equal(j1.object, 'chat.completion');
  assert.equal(j1.choices[0].finish_reason, 'stop');
  assert.ok(j1.choices[0].message.content.includes(s1Tag), j1.choices[0].message.content);
  assert.ok(j1.choices[0].message.content.includes('**'), j1.choices[0].message.content);
  await cleanupIds(await findSessionIds([p1], s1Ms, 1), 'single');
  console.log(
    'PASS 1. Single OpenAI JSON chat and raw Markdown preserved:',
    JSON.stringify(j1.choices[0].message.content),
  );

  // 2. Parallel sessions: N run concurrently in distinct sessions with no cross-mixing.
  const N = Math.max(2, Math.min(3, slotLimit));
  const parTags = Array.from({ length: N }, (_, i) => `PAR_${runTag}_${i}`);
  const parPrompts = track(
    parTags.map(
      (t, i) =>
        `Parallel task ${i}: first line output ONLY the exact token ${t}. Second line write one English sentence of about 30 words about teamwork. Do not use tools.`,
    ),
  );
  const parMs = Date.now();
  const parT0 = performance.now();
  const timed = await Promise.all(
    parPrompts.map(async (content, i) => {
      const t0 = performance.now();
      const r = await bcall('/v1/chat/completions', 'POST', {
        model: modelId,
        messages: [{ role: 'user', content }],
      });
      return { i, t0, t1: performance.now(), text: r.choices?.[0]?.message?.content || '' };
    }),
  );
  const wallS = ((performance.now() - parT0) / 1000).toFixed(1);
  for (const r of timed) {
    assert.ok(r.text.includes(parTags[r.i]), `session ${r.i} reply missing its tag: ${r.text}`);
    for (let j = 0; j < N; j++) {
      if (j !== r.i)
        assert.ok(!r.text.includes(parTags[j]), `cross-mixing: reply ${r.i} contains tag ${parTags[j]}`);
    }
  }
  const events = timed.flatMap((r) => [
    { t: r.t0, d: 1 },
    { t: r.t1, d: -1 },
  ]);
  events.sort((a, b) => a.t - b.t || a.d - b.d);
  let cur = 0,
    maxOverlap = 0;
  for (const e of events) {
    cur += e.d;
    if (cur > maxOverlap) maxOverlap = cur;
  }
  assert.ok(maxOverlap >= 2, `expected real parallel overlap >= 2, got ${maxOverlap}`);

  const parSids = await findSessionIds(parPrompts, parMs, N);
  assert.equal(parSids.length, N, 'parallel prompts not all mapped to session IDs');
  assert.equal(new Set(parSids).size, N, 'parallel requests did not get distinct session IDs');
  for (let i = 0; i < N; i++) {
    const md = store.markdownForSession(parSids[i]);
    assert.ok(md.includes(parTags[i]), `session ${parSids[i]} DB text missing tag ${parTags[i]}`);
  }
  console.log(
    `PASS 2. ${N} requests ran in parallel (max simultaneous = ${maxOverlap}, wall ${wallS}s), distinct sessions=${new Set(parSids).size}, zero cross-mixing`,
  );
  await cleanupIds(parSids, 'parallel');

  // 3. Excess requests beyond slot limit abort while queued in bridge -> 0 phantom sessions.
  const L = Math.min(4, Math.max(2, slotLimit));
  const occTags = Array.from({ length: L }, (_, i) => `OCC_${runTag}_${i}`);
  const occPrompts = track(
    occTags.map(
      (t, i) =>
        `Worker ${i}: first line output ONLY ${t}. Second line one sentence of about 30 words about queues. Do not use tools.`,
    ),
  );
  const qPrompts = track(
    [0, 1].map((j) => `Queued extra ${j}: reply only Q_${runTag}_${j}. Do not use tools.`),
  );
  const qMs = Date.now();
  const occPromises = occPrompts.map((content) =>
    bcall(
      '/v1/chat/completions',
      'POST',
      { model: modelId, messages: [{ role: 'user', content }] },
      240000,
    ).then(
      (r) => ({ ok: true, r }),
      (e) => ({ ok: false, e }),
    ),
  );
  const qAcs = [new AbortController(), new AbortController()];
  const qPromises = qPrompts.map((content, i) =>
    bcall(
      '/v1/chat/completions',
      'POST',
      { model: modelId, messages: [{ role: 'user', content }] },
      240000,
      qAcs[i].signal,
    ).then(
      (r) => ({ ok: true, r }),
      (e) => ({ ok: false, e }),
    ),
  );
  setTimeout(() => qAcs.forEach((c) => c.abort()), 2000);
  const [occSettled, qSettled] = await Promise.all([Promise.all(occPromises), Promise.all(qPromises)]);
  for (let i = 0; i < L; i++) {
    assert.ok(occSettled[i].ok, `occupier ${i} failed: ${occSettled[i].e?.message}`);
    assert.ok(occSettled[i].r.choices[0].message.content.includes(occTags[i]));
  }
  for (let i = 0; i < qSettled.length; i++) {
    assert.equal(qSettled[i].ok, false, `queued extra ${i} unexpectedly succeeded after abort`);
  }
  const qSids = await findSessionIds(qPrompts, qMs, 0, 2000);
  assert.equal(qSids.length, 0, 'aborted queued requests created phantom sessions!');
  const occSids = await findSessionIds(occPrompts, qMs, L);
  assert.equal(occSids.length, L, 'occupiers not all found');
  assert.equal(new Set(occSids).size, L, 'occupiers did not run in distinct sessions');
  await cleanupIds(occSids, 'queue-abort');
  console.log(
    `PASS 3. ${L} active sessions ran while 2 extra queued requests aborted cleanly with 0 phantom sessions`,
  );

  // 4. Abort one RUNNING session: only its own session is stopped; sibling session completes normally.
  if (slotLimit >= 2) {
    const tagA = `STOP_${runTag}`;
    const tagB = `KEEP_${runTag}`;
    const [promptA, promptB] = track([
      `Session A: start with exact token ${tagA} on line 1, then write a detailed numbered list of 30 points (each point at least 40 words) explaining distributed consensus protocols. Do not use tools.`,
      `Reply only ${tagB}. Do not use tools.`,
    ]);
    const aMs = Date.now();
    const acA = new AbortController();
    const pa = bcall(
      '/v1/chat/completions',
      'POST',
      { model: modelId, messages: [{ role: 'user', content: promptA }] },
      240000,
      acA.signal,
    ).then(
      (r) => ({ ok: true, r }),
      (e) => ({ ok: false, e }),
    );
    const pb = bcall(
      '/v1/chat/completions',
      'POST',
      {
        model: modelId,
        messages: [{ role: 'user', content: promptB }],
      },
      240000,
    ).then(
      (r) => ({ ok: true, r }),
      (e) => ({ ok: false, e, message: e.message }),
    );
    // Abort only after session A's prompt has landed in SQLite and had time to start running.
    // A fixed 10s timer raced slow UI submits and aborted A before its Run click (no session A row).
    const stopTimer = (async () => {
      for (let i = 0; i < 100; i++) {
        if (store.sessionIdsForPrompts([promptA], { sinceMs: aMs }).length) {
          await sleep(1500);
          acA.abort();
          return;
        }
        await sleep(300);
      }
      acA.abort();
    })();
    const [ra, rb] = await Promise.all([pa, pb]);
    await stopTimer;
    assert.equal(ra.ok, false, 'aborted session A unexpectedly succeeded');
    assert.ok(rb.ok, `sibling B failed: ${rb.message}`);
    assert.ok(
      rb.r.choices[0].message.content.includes(tagB),
      `sibling B corrupted by A abort: ${rb.r.choices[0].message.content}`,
    );
    assert.ok(!rb.r.choices[0].message.content.includes(tagA), 'sibling B received A marker');

    const sidsA = await findSessionIds([promptA], aMs, 1, 10000);
    const sidsB = await findSessionIds([promptB], aMs, 1, 10000);
    assert.equal(sidsA.length, 1, 'session A id not found');
    assert.equal(sidsB.length, 1, 'session B id not found');
    const [sidA] = sidsA;
    const [sidB] = sidsB;
    assert.notEqual(sidA, sidB);

    let stateA = null;
    for (let i = 0; i < 60; i++) {
      stateA = store.execState(sidA);
      if (stateA === 'cancelled') break;
      await sleep(800);
    }
    assert.equal(stateA, 'cancelled', `aborted session A expected state cancelled, got ${stateA}`);
    const stateB = store.execState(sidB);
    assert.equal(stateB, 'completed', `sibling session B expected completed, got ${stateB}`);
    await cleanupIds([sidA, sidB], 'targeted-stop');
    console.log(
      'PASS 4. Aborting running session A cancelled only A (state=cancelled); sibling B completed untouched',
    );
  }

  // 5. Standard OpenAI SSE stream.
  const sseTag = `CUT_SSE_${runTag}`;
  const [ssePrompt] = track([`Reply only ${sseTag}. Do not use tools.`]);
  const sseMs = Date.now();
  const gwFile = join(homedir(), '.config', 'magpie', 'gateway.json');
  let sseUrl = `${bridge}/v1/chat/completions`;
  let sseHeaders = H;
  let sseModel = modelId;
  if (fs.existsSync(gwFile)) {
    const gw = JSON.parse(fs.readFileSync(gwFile, 'utf8'));
    const gwAddr = gw.addr || `127.0.0.1:${gw.port || 3425}`;
    sseUrl = `http://${gwAddr}/v1/chat/completions`;
    sseHeaders = { authorization: 'Bearer magpie', 'content-type': 'application/json' };
    sseModel = `cut/${modelId}`;
  } else {
    console.log('Magpie not installed; testing SSE directly on cut bridge');
  }
  const sr = await fetch(sseUrl, {
    method: 'POST',
    headers: sseHeaders,
    body: JSON.stringify({
      model: sseModel,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: ssePrompt }],
    }),
    signal: AbortSignal.timeout(300000),
  });
  const sseText = await sr.text();
  assert.equal(sr.status, 200, `SSE HTTP ${sr.status}: ${sseText.slice(0, 300)}`);
  let content = '',
    sawDone = false,
    sawStop = false;
  for (const line of sseText.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const p = line.slice(5).trim();
    if (p === '[DONE]') {
      sawDone = true;
      continue;
    }
    const c = JSON.parse(p);
    content += c.choices?.[0]?.delta?.content || '';
    if (c.choices?.[0]?.finish_reason === 'stop') sawStop = true;
  }
  assert.ok(sawDone && sawStop, 'SSE missing [DONE] or stop');
  assert.ok(content.includes(sseTag), content);
  await cleanupIds(await findSessionIds([ssePrompt], sseMs, 1), 'sse');
  console.log('PASS 5. SSE standard chunks + [DONE]:', JSON.stringify(content));
  console.log('ALL PARALLEL REAL TESTS PASSED.');
} finally {
  try {
    const leftover = ownTestSessionIds();
    if (leftover.length) {
      console.log(`Final cleanup of ${leftover.length} remaining test-owned session(s)...`);
      await bcall('/v1/sessions/delete', 'POST', { sessionIds: leftover }, 180000).catch((e) =>
        console.error('Final cleanup error:', e.message),
      );
    }
  } catch (e) {
    console.error('Final cleanup lookup error:', e.message);
  }
  store.close();
}
