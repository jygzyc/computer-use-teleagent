import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TeleAgent } from '../teleagent.mjs';
import { startBridge } from '../server.mjs';

test('failed background input never switches to foreground or loses targeting', async () => {
  const calls = [];
  const a = new TeleAgent({
    driver: {
      callTool: async (name, raw) => {
        calls.push([name, JSON.parse(raw)]);
        return { isError: true, text: 'unknown argument delivery_mode' };
      },
    },
  });
  const w = { pid: 1, wid: 2 };
  for (const action of [
    () => a.click(w, 'token'),
    () => a.press(w, 'escape'),
    () => a.hotkey(w, ['ctrl', 'v']),
  ])
    await assert.rejects(action, /unknown argument/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([, args]) => args.delivery_mode === 'background'));
});

test('only one Run even when confirmation is delayed', async () => {
  const a = new TeleAgent();
  let clicks = 0,
    writes = 0,
    checks = 0;
  a.read = async () => [
    { role: 'AXTextArea', value: writes ? 'hello' : '' },
    { role: 'AXButton', label: '运行' },
  ];
  a.isFreshComposer = () => true;
  a.paste = async () => {
    writes++;
  };
  a.click = async () => {
    clicks++;
  };
  await a.typePrompt({}, 'hello', null, () => clicks > 0 && ++checks === 9);
  assert.deepEqual([clicks, writes], [1, 1]);
});

test('model requests share one menu operation and support explicit refresh', async () => {
  let reads = 0;
  const b = startBridge({
    key: 'qa',
    port: 0,
    agent: {
      async listModels() {
        reads++;
        await new Promise((r) => setTimeout(r, 30));
        return [{ id: 'a' }];
      },
    },
  });
  await b.listen();
  try {
    const read = async (q = '') => {
      const r = await fetch('http://127.0.0.1:' + b.server.address().port + '/v1/models' + q, {
        headers: { authorization: 'Bearer qa' },
      });
      assert.equal((await r.json()).data[0].id, 'a');
    };
    await Promise.all([read(), read()]);
    await read();
    assert.equal(reads, 1);
    await read('?refresh=1');
    assert.equal(reads, 2);
  } finally {
    await b.close();
  }
});
