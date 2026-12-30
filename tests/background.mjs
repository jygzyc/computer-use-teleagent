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

test('Windows pastes a long prompt once and refuses a changed draft', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const a = new TeleAgent();
  const prompt = '中文😀\r\n\tPi'.repeat(1500);
  let clipboard = 'original',
    draft = '',
    reads = 0;
  const keys = [];
  a.isFreshComposer = () => true;
  a.read = async () => [
    { role: 'AXTextArea', token: 'editor', value: draft && ++reads > 1 ? draft + 'x' : draft },
    { role: 'AXButton', label: '运行', enabled: !!draft },
  ];
  a.callTool = async (name, args) => {
    if (name === 'click') return assert.equal(args.element_token, 'editor');
    if (name === 'clipboard_read') return { inner: { text: clipboard } };
    if (name === 'clipboard_write') return (clipboard = args.text);
    assert.equal(name, 'hotkey');
    keys.push(args);
    assert.equal(clipboard, prompt);
    draft = clipboard;
  };
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await assert.rejects(a.typePrompt({ pid: 1, wid: 2 }, prompt), /draft changed/);
    assert.deepEqual(keys, [{ pid: 1, window_id: 2, keys: ['ctrl', 'v'], delivery_mode: 'foreground' }]);
    assert.equal(clipboard, 'original');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
