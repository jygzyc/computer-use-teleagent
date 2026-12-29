import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b, 0x08]);

function parseJsonBody(buf) {
  let p = 0;
  while ((p = buf.indexOf(GZIP_MAGIC, p)) >= 0) {
    const off = p;
    p += 3;
    if (off + 10 > buf.length) continue;
    const flg = buf[off + 3];
    if (flg & 0xe0) continue;
    try {
      let q = off + 10;
      if (flg & 4) {
        q += 2 + buf.readUInt16LE(q);
      }
      if (flg & 8) {
        while (buf[q] !== 0) q++;
        q++;
      }
      if (flg & 16) {
        while (buf[q] !== 0) q++;
        q++;
      }
      if (flg & 2) q += 2;
      if (q >= buf.length) continue;
      // Raw deflate stops at its final block and ignores trailing cache records.
      const j = JSON.parse(zlib.inflateRawSync(buf.subarray(q)).toString('utf8').trim());
      if (j && typeof j === 'object') return j;
    } catch {}
  }
  let idx = 0;
  while ((idx = buf.indexOf('{"code":', idx)) >= 0) {
    const s = buf.subarray(idx).toString('utf8');
    let depth = 0,
      inStr = false,
      esc = false,
      end = -1;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (c === '\\') {
        esc = true;
        continue;
      }
      if (c === '"') inStr = !inStr;
      if (inStr) continue;
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end > 0) {
      try {
        return JSON.parse(s.slice(0, end));
      } catch {}
    }
    idx += 8;
  }
  return null;
}

function userDataRoots(env = process.env) {
  const home = homedir();
  const roots = [
    env.TELEAGENT_DATA_DIR,
    join(home, '.local', 'share', 'TeleAgent'),
    join(home, 'Library', 'Application Support', 'TeleAgent'),
    env.APPDATA ? join(env.APPDATA, 'TeleAgent') : '',
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'TeleAgent') : '',
    join(home, '.config', 'TeleAgent'),
  ].filter(Boolean);
  return roots.filter((r) => fs.existsSync(r));
}

function cacheDirs() {
  const dirs = [];
  for (const root of userDataRoots()) {
    const bases = [root];
    try {
      const owner = JSON.parse(fs.readFileSync(join(root, 'current-owner.json'), 'utf8'))?.ownerDir;
      if (owner) bases.push(join(root, 'users', owner));
    } catch {}
    for (const base of bases) {
      const d = join(base, 'Cache', 'Cache_Data');
      if (fs.existsSync(d)) dirs.push(d);
      try {
        for (const name of fs.readdirSync(join(base, 'Partitions'))) {
          const pd = join(base, 'Partitions', name, 'Cache', 'Cache_Data');
          if (fs.existsSync(pd)) dirs.push(pd);
        }
      } catch {}
    }
  }
  return [...new Set(dirs)];
}

function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

let memo = { at: 0, value: null };

export function readTeleAgentQuota({ maxAgeMs = 8000 } = {}) {
  if (memo.value && Date.now() - memo.at < maxAgeMs) return memo.value;

  const today = localDateStr();
  const wanted = [
    { tag: 'userCenter', match: 'portal/companyStore/userCenter', rank: 3 },
    { tag: 'benefitsMy', match: 'portal/benefits/my', rank: 2 },
    { tag: 'todayOverview', match: `usage/stats/overview?startDate=${today}&endDate=${today}`, rank: 1 },
  ];
  const best = new Map();

  for (const dir of cacheDirs()) {
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('_0')) continue;
      const fp = join(dir, f);
      let fd;
      let headStr = '';
      let mtimeMs = 0;
      try {
        fd = fs.openSync(fp, 'r');
        const head = Buffer.alloc(2048);
        const n = fs.readSync(fd, head, 0, head.length, 0);
        fs.closeSync(fd);
        fd = null;
        headStr = head.subarray(0, n).toString('latin1');
        mtimeMs = fs.statSync(fp).mtimeMs;
      } catch {
        if (fd != null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        continue;
      }
      for (const w of wanted) {
        if (!headStr.includes(w.match)) continue;
        const cur = best.get(w.tag);
        if (!cur || w.rank > cur.rank || (w.rank === cur.rank && mtimeMs > cur.mtimeMs)) {
          best.set(w.tag, { tag: w.tag, fp, mtimeMs, rank: w.rank });
        }
      }
    }
  }

  const load = (entry) => {
    if (!entry) return null;
    try {
      const j = parseJsonBody(fs.readFileSync(entry.fp));
      return j?.code === 200 && j.data ? { json: j.data, mtimeMs: entry.mtimeMs } : null;
    } catch {
      return null;
    }
  };

  const uc = load(best.get('userCenter'));
  const bm = load(best.get('benefitsMy'));
  const ov = load(best.get('todayOverview'));

  let balance = null;
  let balanceMtime = 0;
  if (uc && Number.isFinite(Number(uc.json.current_points_balance))) {
    balance = Number(uc.json.current_points_balance);
    balanceMtime = uc.mtimeMs;
  } else if (bm && Number.isFinite(Number(bm.json.pointsBalance))) {
    balance = Number(bm.json.pointsBalance);
    balanceMtime = bm.mtimeMs;
  }

  const value =
    balance == null
      ? {
          ok: false,
          error:
            '未在 TeleAgent 本地缓存中找到积分余额（请先在 TeleAgent 界面里打开一次积分面板或完成一次对话后再试）',
        }
      : (() => {
          const rawAct = Array.isArray(uc?.json?.activities) ? uc.json.activities[0] : null;
          const activity = rawAct
            ? {
                name: rawAct.name || null,
                remainingPoints:
                  rawAct.remaining_activity_points != null ? Number(rawAct.remaining_activity_points) : null,
                totalPoints: rawAct.total_activity_points ?? null,
                expireDays: rawAct.expire_days ?? null,
                endDate: uc.json.end_date || null,
              }
            : null;
          return {
            ok: true,
            unit: '积分',
            balance,
            balanceText: `${balance.toLocaleString('en-US', { maximumFractionDigits: 2 })} 积分`,
            plan: uc?.json?.plan_display_name || null,
            maxConcurrentTasks: uc?.json?.max_concurrent_tasks ?? bm?.json?.maxConcurrentTasks ?? null,
            activity,
            todayUsedPoints:
              ov && Number.isFinite(Number(ov.json.pointsUsed)) ? Number(ov.json.pointsUsed) : null,
            source: uc ? 'teleagent-cache:userCenter' : 'teleagent-cache:benefits/my',
            updatedAt: new Date(balanceMtime).toISOString(),
            ageSeconds: Math.max(0, Math.round((Date.now() - balanceMtime) / 1000)),
          };
        })();

  memo = { at: Date.now(), value };
  return value;
}
