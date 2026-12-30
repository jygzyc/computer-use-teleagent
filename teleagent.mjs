import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from './store.mjs';
import { readTeleAgentQuota } from './quota.mjs';

// Electron ignores background Ctrl+V. Deliver printable UTF-16 units to this HWND only.
// Never send Enter. U+2028 is also normalized by the session store.
async function writeWindowsDraft(w, prompt, signal) {
  const text = prompt.replace(/\r\n?|\n/g, '\u2028');
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error('Unsupported control character in TeleAgent draft');
  const hwnd = Number(w.wid),
    pid = Number(w.pid);
  if (!Number.isSafeInteger(hwnd) || !Number.isSafeInteger(pid) || hwnd <= 0 || pid <= 0)
    throw new Error('Invalid TeleAgent window');
  const command = `
$ErrorActionPreference='Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Draft {
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr h,uint msg,int c,int flags);
 public static void Write(IntPtr h,uint owner,string s){
   uint pid;
   for(int i=0;i<s.Length;i++){
     if(i%64==0){
       if(GetWindowThreadProcessId(h,out pid)==0 || pid!=owner)throw new Exception("TeleAgent window changed");
       if(i>0)System.Threading.Thread.Sleep(12);
     }
     if(!PostMessage(h,258,s[i],1))throw new Exception("TeleAgent text delivery failed");
   }
 }
}
'@
[Draft]::Write([IntPtr]${hwnd},${pid},[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))
`;
  await new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 30000, signal },
      (err) => (err ? reject(err) : resolve()),
    );
    child.stdin.on('error', reject);
    child.stdin.end(Buffer.from(text, 'utf16le').toString('base64'));
  });
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export const clean = (s) =>
  String(s ?? '')
    .replace(/\ufeff/g, '')
    .trim();
export const normPrompt = (s) =>
  clean(s)
    .replace(/\r\n?/g, '\n')
    .replace(/\u2028/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n');
export const draftText = (s) =>
  String(s ?? '')
    .replace(/\ufeff/g, '')
    .replace(/\n$/, '');
const modKey = () => (process.platform === 'darwin' ? 'cmd' : 'ctrl');

const ROLE_MAP = {
  Button: 'AXButton',
  Edit: 'AXTextArea',
  TextBox: 'AXTextArea',
  CheckBox: 'AXCheckBox',
  Text: 'AXStaticText',
  ComboBox: 'AXPopUpButton',
  MenuButton: 'AXPopUpButton',
  SplitButton: 'AXPopUpButton',
};
export const normRole = (role) => ROLE_MAP[role] || role;

export const btn = (nodes, label) => nodes.find((n) => n.role === 'AXButton' && n.label === label);
const safeField = (nodes) => {
  const areas = nodes.filter((n) => n.role === 'AXTextArea');
  const list = areas.length ? areas : nodes.filter((n) => n.role === 'Document');
  if (!list.length) return null;
  return list
    .map((n, i) => ({ n, i }))
    .sort((a, b) => (b.n.frame?.y ?? 0) - (a.n.frame?.y ?? 0) || b.i - a.i)[0].n;
};
export const field = (nodes) => {
  const ed = safeField(nodes);
  if (!ed) throw new Error('TeleAgent message editor not found');
  return ed;
};

const SKIP_LINE = /^(已完成|已暂停|耗时.*|\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}.*)$/;

function promptIndex(nodes, prompt) {
  const want = normPrompt(prompt);
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i].role === 'AXStaticText' && normPrompt(nodes[i].value || nodes[i].label) === want) return i;
  }
  return -1;
}

export function extractAnswer(nodes, prompt) {
  if (btn(nodes, '暂停') || !btn(nodes, '运行')) return null;
  const pIdx = promptIndex(nodes, prompt);
  if (pIdx < 0) return null;
  let end = -1;
  for (let i = nodes.length - 1; i > pIdx; i--) {
    if (nodes[i].role === 'AXButton' && nodes[i].label === '仅复制文本') {
      end = i;
      break;
    }
  }
  if (end <= pIdx) return null;
  const lines = nodes
    .slice(pIdx + 1, end)
    .filter((n) => n.role === 'AXStaticText')
    .map((n) => clean(n.value || n.label))
    .filter((t) => t && !SKIP_LINE.test(t));
  return lines.join('\n').trim() || null;
}

function answerBounds(nodes, prompt) {
  const pIdx = promptIndex(nodes, prompt);
  if (pIdx < 0) return null;
  const after = nodes.slice(pIdx + 1);
  const edRel = after.findIndex((n) => n.role === 'AXTextArea');
  const scope = edRel > 0 ? after.slice(0, edRel) : after;
  return { pIdx, scope };
}

// A failed turn shows 重试 and no 仅复制文本 once idle (e.g. TeleAgent's 模型服务调用失败 card).
export function extractFailure(nodes, prompt) {
  if (btn(nodes, '暂停') || !btn(nodes, '运行')) return null;
  const b = answerBounds(nodes, prompt);
  if (!b) return null;
  const { scope } = b;
  if (scope.some((n) => n.role === 'AXButton' && n.label === '仅复制文本')) return null;
  if (!scope.some((n) => n.role === 'AXButton' && n.label === '重试')) return null;
  const msgs = scope
    .filter((n) => n.role === 'AXStaticText')
    .map((n) => clean(n.value || n.label))
    .filter((t) => t && !SKIP_LINE.test(t) && !t.startsWith('请注意') && !t.startsWith('内容由 AI'));
  return (msgs.find((t) => /失败|错误|Error/i.test(t)) || msgs[0] || 'TeleAgent task failed').slice(0, 300);
}

const safeId = (key) =>
  typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key) ? key : null;

export function loadCatalog(env = process.env) {
  const home = homedir();
  const defaults = [
    join(home, '.local', 'share', 'TeleAgent'),
    join(home, 'Library', 'Application Support', 'TeleAgent'),
    env.APPDATA ? join(env.APPDATA, 'TeleAgent') : '',
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'TeleAgent') : '',
    join(home, '.config', 'TeleAgent'),
  ].filter(Boolean);
  // An invalid override (e.g. a user subdir without current-owner.json, as inherited from a
  // TeleAgent terminal session) must not hide the standard data roots: try it first, then fall
  // back to the defaults instead of silently returning an empty catalog. Per-base errors also
  // fall through to the next base rather than aborting the whole lookup.
  const bases = env.TELEAGENT_DATA_DIR ? [env.TELEAGENT_DATA_DIR, ...defaults] : defaults;
  for (const base of bases) {
    try {
      if (!fs.existsSync(join(base, 'current-owner.json'))) continue;
      const owner = JSON.parse(fs.readFileSync(join(base, 'current-owner.json'), 'utf8'))?.ownerDir;
      if (!owner) continue;
      const catalog = JSON.parse(fs.readFileSync(join(base, 'users', owner, 'model-catalog.json'), 'utf8'));
      const groups = catalog?.state?.catalog?.groups ?? [];
      return groups.flatMap((g) => g.models || []);
    } catch {
      /* Optional local catalog metadata; try the next base. */
    }
  }
  return [];
}

function pickerRowEntries(nodes, catalog) {
  let heading = -1;
  nodes.forEach((n, i) => {
    if (n.role === 'AXStaticText' && clean(n.value || n.label) === '选择模型') heading = i;
  });
  if (heading < 0) return [];
  const names = catalog
    .filter((c) => c?.displayName)
    .slice()
    .sort((a, b) => b.displayName.length - a.displayName.length);
  const out = [];
  for (let i = heading + 1; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.enabled === false) continue;
    const v = String(n.val ?? n.value ?? '');
    const hasValueFlag = v === '0' || v === '1';
    if (!hasValueFlag && typeof n.selected !== 'boolean') continue;
    const label = clean(n.label);
    if (!label) continue;
    const hit = names.find((c) => label === c.displayName || label.startsWith(`${c.displayName} `));
    // macOS rows are checkboxes/menu items; Windows UIA exposes model rows as wide AXButtons.
    // Non-model footer buttons like 模型设置 have neither a catalog match nor a boolean selected state.
    if (n.role === 'AXButton') {
      if (!hit) continue;
    } else if (n.role !== 'AXCheckBox' && n.role !== 'MenuItem') {
      continue;
    }
    const name = hit ? hit.displayName : label.split(/\s+/)[0];
    const id = hit?.modelID || safeId(name);
    if (!name || !id) continue;
    const limits = hit?.limits || {};
    out.push({
      node: n,
      m: {
        id,
        name,
        selected: hasValueFlag ? v === '1' : n.selected === true,
        source: 'teleagent_ui',
        ...(limits.context > 0 ? { context_window: limits.context } : {}),
        ...(limits.output > 0 ? { max_output_tokens: limits.output } : {}),
      },
    });
  }
  return out;
}

export function pickerRows(nodes, catalog = []) {
  const out = [];
  const seen = new Map();
  for (const { m } of pickerRowEntries(nodes, catalog)) {
    seen.set(m.id, (seen.get(m.id) || 0) + 1);
    out.push(m);
  }
  return out.filter((m) => seen.get(m.id) === 1);
}

const STATUS_RE = /^(已完成|已暂停|运行中|执行中|排队中)$/;
const isMenuRole = (n) => ['AXButton', 'AXMenuItem', 'MenuItem'].includes(n.role);
const deletePromptNode = (nodes) =>
  nodes.find((n) => n.role === 'AXStaticText' && clean(n.value || n.label).startsWith('删除任务'));

export function sessionInfo(nodes) {
  const groups = nodes
    .filter(
      (n) =>
        n.role === 'AXButton' &&
        /\(\d+\)\s*$/.test(clean(n.label)) &&
        (n.frame?.w ?? 0) >= 60 &&
        (n.frame?.h ?? 99) <= 80,
    )
    .sort((a, b) => a.frame.y - b.frame.y);
  const moreBtns = nodes.filter(
    (n) =>
      (n.role === 'AXPopUpButton' || isMenuRole(n)) &&
      clean(n.label) === '更多操作' &&
      (n.frame?.w ?? 99) <= 40,
  );
  const rows = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const top = g.frame.y;
    const bottom = gi + 1 < groups.length ? groups[gi + 1].frame.y : Infinity;
    const group = clean(g.label).replace(/\s*\(\d+\)\s*$/, '');
    for (const r of nodes) {
      if (r.role !== 'AXButton' || r.enabled === false) continue;
      const x = r.frame?.x;
      const y = r.frame?.y;
      if (x == null || y == null || y <= top || y >= bottom) continue;
      if (x <= g.frame.x + 4 || x >= g.frame.x + 45 || (r.frame?.h ?? 99) > 80) continue;
      const title = clean(r.label);
      if (!title || title === '查看更多' || /\(\d+\)\s*$/.test(title)) continue;
      const tol = Math.max(10, (r.frame?.h || 24) * 0.6);
      const more = moreBtns.find(
        (m) => m.frame?.y != null && Math.abs(m.frame.y - y) <= tol && (m.frame.x ?? 0) > x,
      );
      if (!more) continue;
      const st = nodes.find(
        (n) =>
          n.role === 'AXStaticText' &&
          n.frame?.y != null &&
          Math.abs(n.frame.y - y) <= tol &&
          STATUS_RE.test(clean(n.value || n.label)),
      );
      rows.push({
        title,
        status: st ? clean(st.value || st.label) : '',
        group,
        rowToken: r.token,
        moreToken: more.token,
        y,
      });
    }
  }
  rows.sort((a, b) => a.y - b.y);
  return {
    groups: groups.map((g) => {
      const label = clean(g.label);
      return {
        name: label.replace(/\s*\(\d+\)\s*$/, ''),
        count: Number(label.match(/\((\d+)\)\s*$/)[1]),
      };
    }),
    rows: rows.map(({ y, ...r }) => r),
  };
}

// FIFO semaphore for active TeleAgent sessions; waiting callers can abort before touching the UI.
class Slots {
  constructor(limit) {
    this.limit = Math.max(1, Math.min(16, Math.floor(Number(limit) || 1)));
    this.active = 0;
    this.q = [];
  }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('aborted'));
    return new Promise((resolve, reject) => {
      const it = { signal, settled: false, resolve, onAbort: null };
      it.onAbort = () => {
        if (it.settled) return;
        it.settled = true;
        const i = this.q.indexOf(it);
        if (i >= 0) this.q.splice(i, 1);
        reject(signal.reason || new Error('aborted'));
      };
      signal?.addEventListener('abort', it.onAbort, { once: true });
      this.q.push(it);
      this.pump();
    });
  }

  pump() {
    while (this.active < this.limit && this.q.length) {
      const it = this.q.shift();
      if (it.settled) continue;
      it.settled = true;
      it.signal?.removeEventListener('abort', it.onAbort);
      this.active++;
      let released = false;
      it.resolve(() => {
        if (!released) {
          released = true;
          this.active--;
          this.pump();
        }
      });
    }
  }
}

function defaultMaxConcurrent() {
  const envN = Number(process.env.CUT_MAX_CONCURRENCY);
  if (Number.isFinite(envN) && envN >= 1) return Math.floor(envN);
  try {
    const n = Number(readTeleAgentQuota()?.maxConcurrentTasks);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  } catch {}
  return 3;
}

function remember(set, val) {
  set.delete(val);
  set.add(val);
  while (set.size > 5000) set.delete(set.values().next().value);
}

function pageMatchesPrompt(nodes, prompt) {
  if (promptIndex(nodes, prompt) >= 0) return true;
  const flat = normPrompt(prompt).replace(/\s+/g, ' ');
  const tail = flat.slice(-36);
  if (tail.length < 8) return false;
  const hay = nodes
    .filter((n) => n.role === 'AXStaticText')
    .map((n) => normPrompt(n.value || n.label).replace(/\s+/g, ' '))
    .join(' ');
  return hay.includes(tail);
}

// Driver-level failures that leave the cached runtime unusable; probes must rethrow them so
// serial() can reset the driver (see resetDriverOnFatal) instead of masking them as UI errors.
const FATAL_DRIVER_TAGS = ['Protocol', 'Transport', 'Shutdown', 'Worker'];
const isFatalDriverError = (e) => FATAL_DRIVER_TAGS.includes(e?.tag);

export class TeleAgent {
  constructor({
    driver = null,
    inactivityMs = 240000,
    permissionMode = process.env.CUT_PERMISSION_MODE || '全自动执行',
    maxConcurrent = null,
  } = {}) {
    this.driver = driver;
    this.injectedDriver = !!driver;
    this.inactivityMs = inactivityMs;
    this.permissionMode = permissionMode;
    this.slots = new Slots(maxConcurrent || defaultMaxConcurrent());
    this.tail = Promise.resolve();
    this.known = [];
    this.store = null;
    this.storeFailed = false;
    this.claimedMsgIds = new Set();
    this.claimedSessionIds = new Set();
  }

  serial(fn) {
    const job = this.tail.then(fn, fn).catch((e) => {
      this.resetDriverOnFatal(e);
      throw e;
    });
    this.tail = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  // A broken in-process runtime (e.g. DriverError.Protocol after an interrupted call) fails every
  // later call forever because getDriver() caches the instance. Drop it on driver-level errors so
  // the next request recreates a fresh runtime instead of requiring a manual bridge restart.
  // Injected test drivers are never dropped.
  resetDriverOnFatal(e) {
    if (this.injectedDriver || !this.driver || !isFatalDriverError(e)) return;
    const broken = this.driver;
    this.driver = null;
    (async () => {
      try {
        await broken.shutdown();
      } catch {}
      try {
        broken.uniffiDestroy();
      } catch {}
    })();
  }

  async getDriver() {
    if (!this.driver) {
      const { CuaDriver } = await import('@trycua/cua-driver');
      this.driver = CuaDriver.create();
    }
    return this.driver;
  }

  async callTool(name, args, attempt = 0) {
    const driver = await this.getDriver();
    const r = await driver.callTool(name, JSON.stringify(args));
    // UniFFI ToolResult carries structured results in structuredJson and a human summary in text.
    let inner = null;
    if (r?.structuredJson) {
      try {
        inner = JSON.parse(r.structuredJson);
      } catch {
        inner = null;
      }
    }
    const text = typeof r?.text === 'string' ? r.text : r?.content?.map((c) => c.text || '').join('') || '';
    if (!inner && text) {
      try {
        inner = JSON.parse(text);
      } catch {
        inner = null;
      }
    }
    if (r?.isError || inner?.isError) {
      const msg = inner?.message || inner?.error || text || `${name} failed`;
      const m = String(msg).match(/unknown (?:argument|field)\s+[`'"]?([A-Za-z0-9_]+)/i);
      if (
        m &&
        !['delivery_mode', 'element_token', 'window_id', 'pid', 'action'].includes(m[1]) &&
        attempt < 4 &&
        Object.prototype.hasOwnProperty.call(args, m[1])
      ) {
        const next = { ...args };
        delete next[m[1]];
        return this.callTool(name, next, attempt + 1);
      }
      throw new Error(msg);
    }
    return { text, inner };
  }

  async win() {
    const driver = await this.getDriver();
    let pids = [];
    try {
      const res = await driver.listApps();
      const apps = Array.isArray(res) ? res : res?.apps || [];
      // Windows listApps name may be "TeleAgent.exe" or an uninstall display name; bundleId is often null there.
      pids = apps
        .filter(
          (a) =>
            a.running !== false && (/teleagent/i.test(a.name || '') || /teleagent/i.test(a.bundleId || '')),
        )
        .map((a) => a.pid);
    } catch (e) {
      if (isFatalDriverError(e)) throw e;
      pids = [];
    }
    if (!pids.length) {
      // Fallback: Windows process names from listWindows (e.g. TeleAgent.exe).
      try {
        const { windows = [] } = await driver.listWindows({});
        pids = windows
          .filter((w) => /teleagent/i.test(w.appName || ''))
          .map((w) => w.pid)
          .filter(Boolean);
      } catch (e) {
        if (isFatalDriverError(e)) throw e;
        pids = [];
      }
    }
    const mains = [];
    for (const pid of [...new Set(pids)]) {
      const { windows = [] } = await driver.listWindows({ pid });
      for (const w of windows) {
        // layer 0 non-minimized is the main window (isOnScreen is false on another macOS Space).
        if ((w.layer == null || w.layer === 0) && !w.minimized) mains.push(w);
      }
    }
    const titled = mains.filter((w) => w.title);
    const list = titled.length ? titled : mains;
    if (list.length !== 1) throw new Error('Expected one open TeleAgent main window');
    const main = list[0];
    return {
      pid: main.pid,
      windowId: main.windowId,
      wid: Number(main.windowId),
      title: main.title,
      bounds: main.bounds || main.frame || null,
    };
  }

  async read(w) {
    const driver = await this.getDriver();
    const st = await driver.getWindowState({
      pid: w.pid,
      windowId: w.windowId,
      includeAccessibilityTree: true,
      treeFormat: 'elements',
      includeScreenshot: false,
      timeoutMs: 8000,
      maxElements: 4000,
    });
    if (st.windowTitle && !/teleagent|星辰超级智能体/i.test(st.windowTitle)) {
      throw new Error('TeleAgent window changed');
    }
    return (st.elements || []).map((e) => ({
      role: normRole(e.role),
      label: e.label || '',
      value: e.value || '',
      val: e.value,
      focused: e.focused === true,
      selected: typeof e.selected === 'boolean' ? e.selected : undefined,
      depth: e.depth,
      enabled: e.enabled !== false,
      token: e.elementToken,
      frame: e.frame || null,
    }));
  }

  click(w, node) {
    const token = node?.token || node?.elementToken || (typeof node === 'string' ? node : null);
    if (!token) return Promise.reject(new Error('Missing TeleAgent control token'));
    return this.callTool('click', { element_token: token, action: 'press', delivery_mode: 'background' });
  }

  escapeMenu(w) {
    return this.press(w, 'escape').catch(() => {});
  }

  press(w, key, modifiers) {
    return this.callTool('press_key', {
      pid: w.pid,
      window_id: w.wid,
      key,
      ...(modifiers ? { modifiers } : {}),
      delivery_mode: 'background',
    });
  }

  hotkey(w, keys) {
    return this.callTool('hotkey', { pid: w.pid, window_id: w.wid, keys, delivery_mode: 'background' });
  }

  findSelector(nodes) {
    return (
      nodes.find((n) => n.role === 'AXPopUpButton' && n.label === '选择模型') ||
      nodes.find((n) => n.role === 'AXButton' && n.label === '选择模型')
    );
  }

  isPickerOpen(nodes) {
    return nodes.some((n) => n.role === 'AXStaticText' && clean(n.value || n.label) === '选择模型');
  }

  async closeMenu(w, isOpen, toggle) {
    for (let i = 0; i < 10; i++) {
      const nodes = await this.read(w);
      if (!isOpen(nodes)) return;
      if (!i) {
        if (process.platform === 'win32') await this.click(w, toggle(nodes));
        else await this.escapeMenu(w);
      }
      await sleep(180);
    }
    throw new Error('TeleAgent menu did not close in the background');
  }

  closePicker(w) {
    return this.closeMenu(
      w,
      (n) => this.isPickerOpen(n),
      (n) => this.findSelector(n),
    );
  }

  modelLabel(nodes) {
    const selector = this.findSelector(nodes);
    if (!selector) return '';
    const next = nodes[nodes.indexOf(selector) + 1];
    return clean(selector.value || (next?.role === 'AXStaticText' ? next.value || next.label : ''));
  }

  async openDropdown(w, control, value) {
    if (process.platform !== 'darwin' || control.role !== 'AXPopUpButton' || !value)
      return this.click(w, control);
    // Electron exposes custom popup rows outside the native select. Check the resulting tree
    // when AX reports no native options, without sending another press.
    try {
      await this.callTool('set_value', { element_token: control.token, value });
    } catch (e) {
      if (!/exposed no options/i.test(e.message)) throw e;
    }
  }

  async openPicker(w, catalog) {
    const initial = await this.read(w);
    if (!this.isPickerOpen(initial)) {
      const sel = this.findSelector(initial);
      if (!sel) throw new Error('TeleAgent model selector not found');
      await this.openDropdown(w, sel, this.modelLabel(initial));
    }
    const cat = catalog || loadCatalog();
    let lastKey = '';
    for (let i = 0; i < 28; i++) {
      await sleep(200);
      const nodes = await this.read(w);
      if (!this.isPickerOpen(nodes)) continue;
      const rows = pickerRowEntries(nodes, cat);
      const key = rows.map((r) => `${r.m.id}:${r.m.selected}`).join('|');
      if (rows.length && key === lastKey) return rows;
      lastKey = key;
    }
    await this.closePicker(w);
    throw new Error('Cannot read TeleAgent model picker rows');
  }

  async scrollPicker(w, direction = 'down') {
    const nodes = await this.read(w);
    const cat = loadCatalog();
    const rows = pickerRowEntries(nodes, cat);
    const anchorRow = direction === 'down' ? rows[rows.length - 1] : rows[0];
    const target = anchorRow?.node?.token || this.findSelector(nodes)?.token;
    const args = {
      pid: w.pid,
      window_id: w.wid,
      direction,
      amount: 4,
      by: 'line',
      ...(target ? { element_token: target } : {}),
    };
    await this.callTool('scroll', { ...args, delivery_mode: 'background' });
    await sleep(250);
  }

  async listPickerAll(w, catalog) {
    const cat = catalog || loadCatalog();
    const seen = new Map();
    for (let step = 0; step < 8; step++) {
      const nodes = await this.read(w);
      if (!this.isPickerOpen(nodes)) break;
      for (const r of pickerRowEntries(nodes, cat)) {
        const prev = seen.get(r.m.id);
        if (!prev || r.m.selected) seen.set(r.m.id, r.m);
      }
      if (cat.length && seen.size >= cat.length) break;
      const beforeKey = [...seen.keys()].join('|');
      await this.scrollPicker(w, 'down');
      const afterNodes = await this.read(w);
      for (const r of pickerRowEntries(afterNodes, cat)) {
        const prev = seen.get(r.m.id);
        if (!prev || r.m.selected) seen.set(r.m.id, r.m);
      }
      if (step >= 2 && [...seen.keys()].join('|') === beforeKey) break;
    }
    return [...seen.values()];
  }

  listModels() {
    return this.serial(async () => {
      const w = await this.win();
      await this.openPicker(w);
      try {
        const all = await this.listPickerAll(w);
        if (all.length) this.known = all;
        return this.known.length ? this.known : all;
      } finally {
        await this.closePicker(w);
      }
    });
  }

  modelListCache() {
    return this.known;
  }

  findPickerRow(rows, model) {
    return (
      rows.find((r) => r.m.id === model.id && (!model.name || r.m.name === model.name)) ||
      rows.find((r) => r.m.id === model.id) ||
      (model.name ? rows.find((r) => r.m.name === model.name) : null)
    );
  }

  async selectModel(w, model, signal) {
    signal?.throwIfAborted();
    const matches = (m) => !!m && ((model.id && m.id === model.id) || (model.name && m.name === model.name));
    const cat = loadCatalog();
    const target = cat.find((m) => m.modelID === model.id)?.displayName;
    const correct = (nodes) =>
      target && cat.filter((m) => m.displayName === target).length === 1 && this.modelLabel(nodes) === target;
    if (correct(await this.read(w))) return;
    for (let step = 0; step < 2; step++) {
      signal?.throwIfAborted();
      const rows = await this.openPicker(w);
      try {
        if (matches(rows.find((r) => r.m.selected)?.m)) return;
        if (step === 1) break;
        let entry = this.findPickerRow(rows, model);
        for (let i = 0; i < 8 && !entry; i++) {
          signal?.throwIfAborted();
          await this.scrollPicker(w, 'down');
          const nodes = await this.read(w);
          if (!this.isPickerOpen(nodes)) break;
          entry = this.findPickerRow(pickerRowEntries(nodes, loadCatalog()), model);
        }
        if (!entry) throw new Error(`Model ${model.id || model.name} is not in the TeleAgent picker`);
        await this.click(w, entry.node);
        await sleep(450, signal);
        const updated = await this.read(w);
        if (correct(updated)) return;
        if (
          this.isPickerOpen(updated) &&
          pickerRows(updated, loadCatalog()).some((m) => m.selected && matches(m))
        )
          return;
      } finally {
        await this.closePicker(w);
      }
    }
    throw new Error('TeleAgent model selection was not verified. Nothing submitted');
  }

  isSidebarExpanded(nodes) {
    return nodes.some(
      (n) =>
        n.role === 'AXButton' &&
        (clean(n.label) === '新建任务' || clean(n.value) === '新建任务') &&
        (n.frame?.w ?? 0) > 60,
    );
  }

  // Narrow windows in task view can collapse TeleAgent's left sidebar into an unlabeled icon rail.
  async ensureSidebarOpen(w, signal) {
    let nodes = await this.read(w);
    if (this.isSidebarExpanded(nodes)) return nodes;
    {
      signal?.throwIfAborted();
      const winNode = nodes.find((n) => n.role === 'AXWindow');
      const wf = winNode?.frame || nodes[0]?.frame || { x: 0, y: 0 };
      const wx = wf.x ?? 0;
      const wy = wf.y ?? 0;
      const icons = nodes
        .filter(
          (n) =>
            n.role === 'AXButton' &&
            n.frame &&
            (n.frame.w ?? 99) <= 50 &&
            (n.frame.h ?? 99) <= 60 &&
            (n.frame.x ?? -999) >= wx - 2 &&
            (n.frame.x ?? -999) <= wx + 50 &&
            (n.frame.y ?? -999) >= wy + 35 &&
            (n.frame.y ?? -999) <= wy + 420,
        )
        .sort((a, b) => a.frame.y - b.frame.y);
      const toggle = icons[0];
      if (!toggle) throw new Error('TeleAgent sidebar toggle not found');
      await this.click(w, toggle);
      for (let i = 0; i < 8; i++) {
        await sleep(200, signal);
        nodes = await this.read(w);
        if (this.isSidebarExpanded(nodes)) return nodes;
      }
    }
    throw new Error('TeleAgent sidebar could not be expanded');
  }

  // A fresh task page has the landing-page workspace picker (运行环境) and no session chrome (重命名,
  // 搜索当前会话, 任务进度). Any of those session markers means we are inside an existing conversation.
  isFreshComposer(nodes) {
    const ed = safeField(nodes);
    const perm = nodes.find(
      (n) => (n.role === 'AXPopUpButton' || n.role === 'AXButton') && clean(n.label) === '执行模式',
    );
    const hasWorkspacePicker = nodes.some(
      (n) => (n.role === 'AXPopUpButton' || n.role === 'AXButton') && clean(n.label) === '运行环境',
    );
    const noSessionChrome = !nodes.some(
      (n) =>
        ['AXButton', 'AXPopUpButton', 'AXStaticText'].includes(n.role) &&
        ['重命名', '搜索当前会话', '任务进度', '产物清单'].includes(clean(n.label)),
    );
    const noQueuePlaceholder = !/后续要求|当前任务完成后执行/.test(
      String(ed?.value ?? '') + String(ed?.label ?? ''),
    );
    const hasHistoryActions = nodes.some(
      (n) => n.role === 'AXButton' && ['仅复制文本', '带格式复制', '重试', '复制'].includes(clean(n.label)),
    );
    return Boolean(
      ed &&
      perm &&
      perm.enabled !== false &&
      hasWorkspacePicker &&
      noSessionChrome &&
      !btn(nodes, '暂停') &&
      noQueuePlaceholder &&
      !hasHistoryActions,
    );
  }

  async newTask(w, signal) {
    signal?.throwIfAborted();
    // Never send Escape blindly: Escape on an in-flight conversation view aborts its running task.
    const cur = await this.read(w);
    if (this.isPickerOpen(cur)) await this.closePicker(w);
    else if (this.isPermMenuOpen(cur)) await this.closePermMenu(w);
    const empty = (nodes) => this.isFreshComposer(nodes) && !clean(draftText(field(nodes).value));
    let nodes = await this.read(w);
    if (empty(nodes)) return;
    nodes = await this.ensureSidebarOpen(w, signal);
    signal?.throwIfAborted();
    const btnNew = nodes
      .filter((n) => n.role === 'AXButton' && clean(n.label) === '新建任务' && (n.frame?.w ?? 0) > 100)
      .sort((a, b) => (a.frame?.y ?? 0) - (b.frame?.y ?? 0))[0];
    if (btnNew) {
      await this.click(w, btnNew);
      for (let i = 0; i < 20; i++) {
        await sleep(250, signal);
        if (empty(await this.read(w))) return;
      }
    }
    throw new Error('Cannot confirm a fresh TeleAgent new-task editor');
  }

  isPermMenuOpen(nodes) {
    return this.permMenuItems(nodes).length > 0;
  }

  permMenuItems(nodes) {
    return nodes.filter(
      (n) =>
        (n.role === 'AXMenuItem' || n.role === 'MenuItem' || n.role === 'RadioButton') &&
        /默认权限|全自动执行/.test(clean(n.label)),
    );
  }

  async openPermMenu(w, signal, mode) {
    signal?.throwIfAborted();
    let nodes = await this.read(w);
    if (this.isPermMenuOpen(nodes)) return nodes;
    const btnPop = nodes.find(
      (n) =>
        (n.role === 'AXPopUpButton' || n.role === 'AXButton') &&
        clean(n.label) === '执行模式' &&
        n.enabled !== false,
    );
    if (!btnPop) throw new Error('TeleAgent permission dropdown not found');
    await this.openDropdown(w, btnPop, mode);
    for (let i = 0; i < 12; i++) {
      await sleep(150, signal);
      nodes = await this.read(w);
      if (this.isPermMenuOpen(nodes)) return nodes;
    }
    throw new Error('TeleAgent permission dropdown did not open');
  }

  closePermMenu(w) {
    return this.closeMenu(
      w,
      (n) => this.isPermMenuOpen(n),
      (n) => btn(n, '执行模式'),
    );
  }

  async ensurePermission(w, mode = '全自动执行', signal) {
    const isChecked = (n) => String(n.value) === '1' || n.selected === true;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const nodes = await this.openPermMenu(w, signal, mode);
      const item = this.permMenuItems(nodes).find((n) => clean(n.label).startsWith(mode));
      if (!item) {
        await this.closePermMenu(w);
        throw new Error(`Permission option "${mode}" not found in dropdown`);
      }
      if (isChecked(item)) {
        await this.closePermMenu(w);
        return true;
      }
      if (attempt) {
        await this.closePermMenu(w);
        break;
      }
      await this.click(w, item);
      await sleep(300, signal);
      await this.closePermMenu(w);
    }
    throw new Error(`Could not verify TeleAgent permission set to ${mode}`);
  }

  // Paste once. Never retry a write if the editor is slow to reflect it.
  async paste(w, nodes, prompt, signal) {
    const ed = field(nodes);
    if (!ed.focused) await this.click(w, ed);
    await sleep(120, signal);
    if (process.platform === 'win32') {
      const cur = await this.read(w);
      if (!this.isFreshComposer(cur) || clean(draftText(field(cur).value)) || btn(cur, '运行')?.enabled)
        throw new Error('Expected an empty, idle TeleAgent editor');
      return writeWindowsDraft(w, prompt, signal);
    }
    const saved = await this.callTool('clipboard_read', { include_text: true });
    const prevText = saved.inner?.text;
    try {
      await this.callTool('clipboard_write', { text: prompt });
      const cur = await this.read(w);
      signal?.throwIfAborted();
      if (!this.isFreshComposer(cur) || clean(draftText(field(cur).value)))
        throw new Error('TeleAgent editor changed before paste');
      await this.hotkey(w, [modKey(), 'v']);
      await sleep(200, signal);
    } finally {
      if (typeof prevText === 'string') {
        const current = await this.callTool('clipboard_read', { include_text: true }).catch(() => null);
        if (current?.inner?.text === prompt)
          await this.callTool('clipboard_write', { text: prevText }).catch(() => {});
      }
    }
  }

  async typePrompt(w, prompt, signal, isConfirmed = null) {
    signal?.throwIfAborted();
    const want = normPrompt(prompt);
    let nodes = await this.read(w);
    if (isConfirmed?.()) return;
    if (!this.isFreshComposer(nodes) || clean(draftText(field(nodes).value)))
      throw new Error('Expected an empty TeleAgent composer. Nothing submitted');
    await this.paste(w, nodes, prompt, signal);
    for (let i = 0; i < 20; i++) {
      signal?.throwIfAborted();
      if (isConfirmed?.()) return;
      nodes = await this.read(w);
      if (!this.isFreshComposer(nodes)) throw new Error('TeleAgent left fresh task page during paste');
      if (normPrompt(draftText(field(nodes).value)) === want) break;
      await sleep(200, signal);
    }
    let run = null;
    for (let i = 0; i < 12 && (!run || run.enabled === false); i++) {
      nodes = await this.read(w);
      if (!this.isFreshComposer(nodes)) throw new Error('TeleAgent left fresh task page before Run');
      if (normPrompt(draftText(safeField(nodes)?.value)) !== want) {
        throw new Error('TeleAgent draft changed before Run. Nothing submitted');
      }
      run = btn(nodes, '运行');
      if (!run || run.enabled === false) await sleep(200, signal);
    }
    if (!run || run.enabled === false)
      throw new Error('TeleAgent Run button is not enabled. Nothing submitted');
    await this.click(w, run);
    for (let i = 0; i < 24; i++) {
      await sleep(300, signal);
      if (isConfirmed?.()) return;
      if (!isConfirmed) {
        const cur = await this.read(w);
        if (
          normPrompt(draftText(safeField(cur)?.value)) !== want &&
          (btn(cur, '暂停') || promptIndex(cur, prompt) >= 0)
        )
          return;
        continue;
      }
    }
    throw Object.assign(new Error('TeleAgent did not start task after Run click'), { status: 502 });
  }

  async copyMarkdown(w, nodes, prompt, signal) {
    const b = answerBounds(nodes, prompt);
    if (!b) return null;
    const btnNode =
      b.scope.findLast((n) => n.role === 'AXButton' && n.label === '带格式复制') ||
      b.scope.findLast((n) => n.role === 'AXButton' && n.label === '仅复制文本');
    if (!btnNode) return null;
    const saved = await this.callTool('clipboard_read', { include_text: true }).catch(() => null);
    const prevText = typeof saved?.inner?.text === 'string' ? saved.inner.text : undefined;
    try {
      signal?.throwIfAborted();
      const sentinel = `__cut_copy_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
      await this.callTool('clipboard_write', { text: sentinel });
      await this.click(w, btnNode);
      for (let i = 0; i < 25; i++) {
        await sleep(150, signal);
        const rd = await this.callTool('clipboard_read', { include_text: true });
        const t = rd.inner?.text;
        if (typeof t === 'string' && t && t !== sentinel) return t.trim();
      }
      return null;
    } finally {
      if (typeof prevText === 'string') {
        await this.callTool('clipboard_write', { text: prevText }).catch(() => {});
      }
    }
  }

  async stopTask(w, guard = null) {
    for (let i = 0; i < 10; i++) {
      if (guard && !guard()) return;
      const nodes = await this.read(w);
      if (guard && !guard()) return;
      const stop = btn(nodes, '暂停');
      if (!stop) return;
      if (!i) await this.clickToken(w, stop.token);
      await sleep(300);
    }
  }

  clickToken(w, token) {
    return this.click(w, token);
  }

  async deleteOneNow(w, target) {
    target = typeof target === 'string' ? { title: target } : target;
    let dbTitle = clean(target.title);
    const store = this.getStore();
    const gone = () => Boolean(target.id && store && !store.hasSession(target.id));
    if (gone()) return { title: dbTitle, ok: true };
    const near = (n, x, y, dx = 110, dy = 340) =>
      n.frame && Math.abs(n.frame.x - x) <= dx && Math.abs(n.frame.y - y) <= dy;
    const enabledItem = (nodes, label, x, y) =>
      nodes.find(
        (n) =>
          n.enabled !== false &&
          (n.role === 'AXButton' || n.role === 'AXMenuItem' || n.role === 'MenuItem') &&
          clean(n.label) === label &&
          (x == null || near(n, x, y)),
      );
    const dialogBtn = (nodes, label) => {
      const p = deletePromptNode(nodes);
      if (!p?.frame) return null;
      return nodes.find(
        (n) =>
          n.enabled !== false &&
          n.role === 'AXButton' &&
          clean(n.label) === label &&
          n.frame &&
          Math.abs(n.frame.y - p.frame.y) < 240 &&
          n.frame.x >= p.frame.x - 40,
      );
    };

    // A newly completed task can still be getting its generated title. Wait without
    // visiting other conversations. Re-resolve the ID to preserve uniqueness checks.
    if (target.id && store && /^New session - /.test(dbTitle)) {
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        const [current] = store.resolveSessionIds([target.id]);
        if (!current?.ok) throw new Error(current?.error || 'Session changed');
        if (current.title !== dbTitle) {
          dbTitle = current.title;
          break;
        }
      }
    }
    const locate = async () => {
      let nodes = await this.ensureSidebarOpen(w);
      if (deletePromptNode(nodes)) {
        await this.escapeMenu(w);
        nodes = await this.read(w);
      }
      const triedHeaders = new Set();
      let expandClicks = 0;
      for (let pass = 0; pass < 6; pass++) {
        const info = sessionInfo(nodes);
        const exact = info.rows.findIndex((r) => r.title === dbTitle);
        if (exact >= 0 && info.rows.filter((r) => r.title === dbTitle).length === 1) {
          return { idx: exact, info, label: dbTitle };
        }
        const nextGroup = nodes.find((n) => {
          if (n.role !== 'AXButton' || n.enabled === false || triedHeaders.has(clean(n.label))) return false;
          const lbl = clean(n.label);
          if (!/\(\d+\)\s*$/.test(lbl) || (n.frame?.w ?? 0) < 60 || (n.frame?.h ?? 99) > 80) return false;
          const gname = lbl.replace(/\s*\(\d+\)\s*$/, '');
          const gcount = Number(lbl.match(/\((\d+)\)\s*$/)[1]);
          return gcount > 0 && !info.rows.some((r) => r.group === gname);
        });
        const expand = nodes.find(
          (n) => n.enabled !== false && n.role === 'AXButton' && clean(n.label) === '查看更多',
        );
        const next = nextGroup || (expandClicks < 2 ? expand : null);
        if (!next) break;
        triedHeaders.add(clean(next.label));
        if (!nextGroup) expandClicks++;
        await this.click(w, next.token).catch(() => {});
        await sleep(350);
        nodes = await this.read(w);
      }
      return null;
    };

    const found = await locate();
    if (!found) throw new Error(`Session "${dbTitle}" not found in sidebar`);
    const row0 = found.info.rows[found.idx];
    if (row0 && /运行中|执行中/.test(row0.status))
      throw new Error(`Session "${found.label}" is still running`);
    const groupBefore = found.info.groups.find((g) => g.name === row0?.group)?.count;
    const beforeCount = found.info.rows.filter((r) => r.title === found.label).length;

    let promptNode = null;
    let sawMenu = false;
    {
      const cur0 = await this.read(w);
      const rowsNow = sessionInfo(cur0).rows;
      const rNow = rowsNow[Math.min(found.idx, rowsNow.length - 1)];
      const moreNode = rNow && cur0.find((n) => n.token === rNow.moreToken);
      if (!rNow || !moreNode) throw new Error(`Row "${found.label}" not visible in sidebar`);
      const mx = moreNode.frame?.x ?? 0;
      const my = moreNode.frame?.y ?? 0;
      if (rNow.title !== found.label) throw new Error('Session row changed before delete');
      await this.openDropdown(w, moreNode, '更多操作');
      let delBtn = null;
      for (let i = 0; i < 15; i++) {
        await sleep(150);
        const cur = await this.read(w);
        promptNode = deletePromptNode(cur);
        if (promptNode) break;
        if (cur.some((n) => clean(n.label) === '删除' && near(n, mx, my))) sawMenu = true;
        const cand = enabledItem(cur, '删除', mx, my);
        if (cand && enabledItem(cur, '重命名', mx, my)) {
          delBtn = cand;
          break;
        }
      }
      if (delBtn && !promptNode) {
        await this.clickToken(w, delBtn.token);
        for (let i = 0; i < 20 && !promptNode; i++) {
          await sleep(200);
          promptNode = deletePromptNode(await this.read(w));
        }
      }
      if (!promptNode && sawMenu) await this.escapeMenu(w);
    }
    if (!promptNode) {
      throw new Error(
        sawMenu
          ? `Row menu for "${found.label}" is disabled`
          : `Delete confirmation did not appear for "${found.label}"`,
      );
    }
    const confirmText = clean(promptNode.value || promptNode.label);
    if (!confirmText.includes(found.label) && !confirmText.includes(dbTitle)) {
      await this.escapeMenu(w);
      throw new Error(`Refused delete: dialog says ${JSON.stringify(confirmText)}`);
    }
    const curDlg = await this.read(w);
    const confirmBtn = dialogBtn(curDlg, '删除');
    if (!confirmBtn || !dialogBtn(curDlg, '取消')) {
      await this.escapeMenu(w);
      throw new Error('Delete dialog buttons not found');
    }
    await this.clickToken(w, confirmBtn.token);

    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const now = await this.read(w);
      if (gone()) return { title: found.label, ok: true };
      const dlg = deletePromptNode(now);
      if (dlg) continue;
      if (target.id && store) continue;
      const infoNow = sessionInfo(now);
      const groupAfter = infoNow.groups.find((g) => g.name === row0?.group)?.count;
      const nowCount = infoNow.rows.filter((r) => r.title === found.label).length;
      if (
        (typeof groupBefore === 'number' && typeof groupAfter === 'number' && groupAfter < groupBefore) ||
        nowCount < beforeCount
      ) {
        return { title: found.label, ok: true };
      }
    }
    throw new Error(`Session "${found.label}" still present after confirming delete`);
  }

  listSessions() {
    return this.serial(async () => {
      const w = await this.win();
      const info = sessionInfo(await this.ensureSidebarOpen(w));
      return {
        groups: info.groups,
        sessions: info.rows.map(({ title, status, group }) => ({ title, status, group })),
      };
    });
  }

  deleteSessions(opts = {}) {
    return this.serial(() => this.deleteSessionsNow(opts));
  }

  async deleteSessionsNow({ titles, sessionIds } = {}) {
    const store = this.getStore();
    const failed = [];
    const targets = [];
    const sidList = Array.isArray(sessionIds)
      ? [...new Set(sessionIds.filter((s) => typeof s === 'string' && s.trim()).map((s) => clean(s)))]
      : [];
    if (sidList.length) {
      if (!store) {
        for (const id of sidList.slice(0, 100))
          failed.push({ title: id, error: 'local session store unavailable' });
      } else {
        for (const r of store.resolveSessionIds(sidList.slice(0, 100))) {
          if (r.ok) targets.push({ id: r.id, title: r.title });
          else failed.push({ title: r.title || r.id, error: r.error });
        }
      }
    }
    const titleSet = new Set(
      Array.isArray(titles)
        ? titles.filter((t) => typeof t === 'string' && t.trim()).map((t) => clean(t))
        : [],
    );
    const targetedTitles = new Set(targets.map((t) => t.title));
    for (const title of titleSet) if (!targetedTitles.has(title)) targets.push({ title });
    if (!targets.length && !failed.length) {
      throw Object.assign(new Error('titles or sessionIds must be non-empty; batch deletion is disabled'), {
        status: 400,
      });
    }
    const w = await this.win();
    await this.ensureSidebarOpen(w);
    const deleted = [];
    for (const target of targets.slice(0, 100)) {
      const label = target.title || target.id;
      try {
        const r = await this.deleteOneNow(w, target);
        deleted.push(r.title || label);
      } catch (e) {
        failed.push({ title: label, error: e?.message || String(e) });
      }
    }
    const after = sessionInfo(await this.read(w).catch(() => []));
    return { deleted, failed, groups: after.groups };
  }

  getStore() {
    if (this.store || this.storeFailed) return this.store;
    try {
      this.store = new SessionStore();
    } catch {
      this.storeFailed = true;
      this.store = null;
    }
    return this.store;
  }

  // Runs inside the short UI serial lock. Only creates and submits one new task, then finds its exact
  // session_id + userMessageId in local SQLite; never waits for the model here.
  async submitTask(prompt, { model, signal, store }) {
    signal?.throwIfAborted();
    const overallSinceMs = Date.now();
    const lookupAny = () => {
      try {
        return store.findSubmitted({
          sinceMs: overallSinceMs,
          prompt,
          strictFirst: false,
        });
      } catch {
        return null;
      }
    };
    // Own a session ONLY if it is not already claimed by another job AND our prompt is its FIRST
    // user message. Never claims messages typed into a pre-existing/shared session.
    const resolveOwn = () => {
      try {
        return store.findSubmitted({
          sinceMs: overallSinceMs,
          prompt,
          claimedMsgIds: this.claimedMsgIds,
          claimedSessionIds: this.claimedSessionIds,
          strictFirst: true,
        });
      } catch {
        return null;
      }
    };
    const strayLanding = () => {
      const own = resolveOwn();
      if (own) return null;
      const any = lookupAny();
      return any || null;
    };
    const claim = (found) => {
      remember(this.claimedMsgIds, found.userMessageId);
      remember(this.claimedSessionIds, found.sessionId);
      return { ...found, prompt };
    };
    const failWithLookup = async (err) => {
      for (let i = 0; i < 16; i++) {
        const found = resolveOwn();
        if (found) {
          err.handle = { ...claim(found) };
          break;
        }
        await sleep(250);
      }
      throw err;
    };

    let lastErr = null;
    const prev = resolveOwn();
    if (prev) return claim(prev);
    if (signal?.aborted) await failWithLookup(signal.reason || new Error('aborted'));
    const w = await this.win();
    try {
      await this.newTask(w, signal);
      signal?.throwIfAborted();
      if (model) await this.selectModel(w, model, signal);
      if (this.permissionMode) await this.ensurePermission(w, this.permissionMode, signal);
      signal?.throwIfAborted();
      await this.typePrompt(w, prompt, signal, () => Boolean(resolveOwn() || lookupAny()));
    } catch (e) {
      lastErr = e;
    }
    if (signal?.aborted) await failWithLookup(signal.reason || lastErr || new Error('aborted'));
    for (let i = 0; i < 8; i++) {
      const found = resolveOwn();
      if (found) return claim(found);
      if (lookupAny()) break;
      await sleep(250);
    }
    const stray = strayLanding();
    if (stray) {
      throw Object.assign(
        new Error(
          'TeleAgent view switched during submit; prompt went to an existing/shared session (stopped to avoid duplicates)',
        ),
        { status: 502 },
      );
    }
    return failWithLookup(
      lastErr || Object.assign(new Error('TeleAgent task could not be submitted after Run'), { status: 502 }),
    );
  }

  // Runs OUTSIDE the UI serial lock: many sessions can be running in parallel while each request
  // polls only its own session_id in the local database and reads its raw Markdown text parts.
  async waitForTurn(store, handle, { signal, inactivityMs } = {}) {
    const budget = inactivityMs || this.inactivityMs;
    let lastActive = Date.now();
    let lastMarker = '';
    let emptySince = 0;
    let triedCopy = false;
    let queryErrs = 0;
    while (true) {
      await sleep(800, signal);
      signal?.throwIfAborted();
      let st;
      try {
        st = store.turnSnapshot(handle);
        queryErrs = 0;
      } catch (e) {
        queryErrs++;
        if (queryErrs > 15) {
          throw Object.assign(new Error(`TeleAgent DB read failed: ${e.message}`), { status: 503 });
        }
        continue;
      }
      if (st.marker !== lastMarker) {
        lastMarker = st.marker;
        lastActive = Date.now();
      }
      if (st.failed) {
        throw Object.assign(new Error(`TeleAgent: ${st.reason || 'task failed'}`), { status: 502 });
      }
      if (st.done && st.allCompleted) {
        const text = store.markdownForSession(handle.sessionId).trim();
        if (text) return { text, sessionId: handle.sessionId, userMessageId: handle.userMessageId };
        if (!emptySince) emptySince = Date.now();
        if (!triedCopy && Date.now() - emptySince > 4000) {
          triedCopy = true;
          const viaUi = await this.copySessionViaUi(store, handle, signal).catch(() => null);
          if (viaUi) return { text: viaUi, sessionId: handle.sessionId, userMessageId: handle.userMessageId };
        }
        if (Date.now() - emptySince > 15000) {
          throw Object.assign(new Error('TeleAgent completed turn without text reply'), { status: 502 });
        }
      }
      if (Date.now() - lastActive > budget) {
        throw Object.assign(new Error('No TeleAgent progress within inactivity budget'), { status: 504 });
      }
    }
  }

  async findSidebarRows(w, title) {
    let nodes = await this.ensureSidebarOpen(w);
    let matches = sessionInfo(nodes).rows.filter((r) => r.title === title);
    for (let i = 0; !matches.length && i < 4; i++) {
      const expand = nodes.find((n) => n.role === 'AXButton' && clean(n.label) === '查看更多');
      if (!expand) break;
      await this.clickToken(w, expand.token).catch(() => {});
      await sleep(300);
      nodes = await this.read(w);
      matches = sessionInfo(nodes).rows.filter((r) => r.title === title);
    }
    return matches;
  }

  copySessionViaUi(store, handle, signal) {
    return this.serial(async () => {
      const title = store.sessionTitle(handle.sessionId);
      if (!title) return null;
      const w = await this.win();
      const rows = await this.findSidebarRows(w, title);
      for (const row of rows.slice(0, 3)) {
        await this.clickToken(w, row.rowToken);
        for (let i = 0; i < 10; i++) {
          await sleep(300, signal);
          const nodes = await this.read(w);
          if (pageMatchesPrompt(nodes, handle.prompt)) {
            const md = await this.copyMarkdown(w, nodes, handle.prompt, signal).catch(() => null);
            return md || extractAnswer(nodes, handle.prompt) || null;
          }
        }
      }
      return null;
    });
  }

  // Stops ONLY handle's own session: requires handle.userMessageId to be that session's first user
  // message AND the visible page to show this task's prompt right before pressing 暂停.
  async stopSessionTurn(store, handle) {
    const owns = () => {
      try {
        return store.isSessionStartedBy(handle.sessionId, handle.userMessageId);
      } catch {
        return false;
      }
    };
    if (!owns() || !store.turnSnapshot(handle).active) return { stopped: false };
    return this.serial(async () => {
      if (!owns() || !store.turnSnapshot(handle).active) return { stopped: false };
      const title = store.sessionTitle(handle.sessionId);
      if (!title) return { stopped: false };
      const w = await this.win();
      const rows = await this.findSidebarRows(w, title);
      for (const row of rows.slice(0, 3)) {
        if (!owns()) return { stopped: false };
        await this.clickToken(w, row.rowToken);
        for (let i = 0; i < 6; i++) {
          await sleep(300);
          if (!owns() || !store.turnSnapshot(handle).active) return { stopped: false };
          const nodes = await this.read(w);
          if (pageMatchesPrompt(nodes, handle.prompt)) {
            await this.stopTask(w, owns);
            return { stopped: true };
          }
        }
      }
      return { stopped: false };
    });
  }

  // Fallback if local SQLite is unavailable on this platform: serialize whole turn via UI as before.
  async askViaUiLocked(prompt, { model, signal, inactivityMs }) {
    signal?.throwIfAborted();
    const w = await this.win();
    await this.newTask(w, signal);
    signal?.throwIfAborted();
    if (model) await this.selectModel(w, model, signal);
    if (this.permissionMode) await this.ensurePermission(w, this.permissionMode, signal);
    try {
      await this.typePrompt(w, prompt, signal);
      const budget = inactivityMs || this.inactivityMs;
      let lastActive = Date.now();
      while (true) {
        await sleep(800, signal);
        const nodes = await this.read(w);
        const failure = extractFailure(nodes, prompt);
        if (failure) throw Object.assign(new Error(`TeleAgent: ${failure}`), { status: 502 });
        if (!btn(nodes, '暂停') && btn(nodes, '运行')) {
          const md = await this.copyMarkdown(w, nodes, prompt, signal).catch(() => null);
          if (md) return { text: md };
          const ans = extractAnswer(nodes, prompt);
          if (ans) return { text: ans };
        }
        if (btn(nodes, '暂停')) lastActive = Date.now();
        if (Date.now() - lastActive > budget) {
          throw Object.assign(new Error('No TeleAgent progress within inactivity budget'), { status: 504 });
        }
      }
    } catch (e) {
      await this.stopTask(w).catch(() => {});
      throw e;
    }
  }

  async ask(prompt, { model, signal, inactivityMs } = {}) {
    signal?.throwIfAborted();
    const store = this.getStore();
    if (!store) {
      return this.serial(() => this.askViaUiLocked(prompt, { model, signal, inactivityMs }));
    }
    const release = await this.slots.acquire(signal);
    let handle = null;
    try {
      handle = await this.serial(() => this.submitTask(prompt, { model, signal, store }));
      return await this.waitForTurn(store, handle, { signal, inactivityMs });
    } catch (e) {
      const h = handle || e?.handle || null;
      if (h) await this.stopSessionTurn(store, h).catch(() => {});
      throw e;
    } finally {
      release();
    }
  }

  accountLabel() {
    const bad = (t) =>
      !t ||
      t.length <= 2 ||
      STATUS_RE.test(t) ||
      /内容由 AI|真实准确性|更多操作|获取TeleAgent|积分福利|今日已领/.test(t);
    const pick = (nodes, w) => {
      const texts = nodes.filter((n) => n.role === 'AXStaticText' && n.frame);
      for (const av of texts) {
        const avText = clean(av.value || av.label);
        if (avText.length > 2 || av.frame.y == null) continue;
        for (const n of texts) {
          if (n === av) continue;
          const t = clean(n.value || n.label);
          const dx = n.frame.x - av.frame.x,
            dy = Math.abs(n.frame.y - av.frame.y);
          if (dx >= 12 && dx <= 80 && dy <= 10 && !bad(t) && /^user_/i.test(t)) return t;
        }
      }
      const direct = texts.find(
        (n) => !bad(clean(n.value || n.label)) && /^user_[\w-]+$/i.test(clean(n.value || n.label)),
      );
      if (direct) return clean(direct.value || direct.label);
      // Otherwise take the left-bottom account nickname next to the avatar (any label, e.g. custom nickname).
      const b = w?.bounds || {};
      const left = Number(b.x) || 0,
        bottom = (Number(b.y) || 0) + (Number(b.height ?? b.h) || 800);
      const cands = texts
        .filter((n) => {
          const t = clean(n.value || n.label);
          return (
            !bad(t) &&
            t.length >= 3 &&
            t.length <= 40 &&
            n.frame.y >= bottom - 95 &&
            n.frame.y <= bottom - 8 &&
            n.frame.x >= left &&
            n.frame.x <= left + 240
          );
        })
        .sort((a, b2) => a.frame.x - b2.frame.x || a.frame.y - b2.frame.y);
      return cands.length ? clean(cands[0].value || cands[0].label) : null;
    };
    return this.serial(async () => {
      try {
        const w = await this.win();
        let nodes = await this.read(w);
        const first = pick(nodes, w);
        if (first) return first;
        nodes = await this.ensureSidebarOpen(w).catch(() => nodes);
        const second = pick(nodes, w);
        if (second) return second;
      } catch {}
      return '本机 TeleAgent';
    });
  }

  async doctor() {
    return this.serial(async () => {
      const w = await this.win();
      const nodes = await this.read(w);
      return {
        content: 'ready',
        windowTitle: w.title || 'TeleAgent',
        running: !!btn(nodes, '暂停'),
        hasDraft: clean(draftText(safeField(nodes)?.value)).length > 0,
        maxConcurrent: this.slots.limit,
        activeTasks: this.slots.active,
      };
    });
  }

  async close() {
    try {
      this.store?.close();
    } catch {}
    this.store = null;
    if (this.driver) {
      try {
        await this.driver.shutdown();
      } catch {}
      try {
        this.driver.uniffiDestroy();
      } catch {}
      this.driver = null;
    }
  }
}
