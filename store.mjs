import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ACTIVE_EX_STATES = new Set(['pending', 'running', 'waiting_interaction', 'cancelling']);
const STOP_EX_STATES = new Set(['failed', 'cancelled', 'blocked']);

const normText = (s) =>
  String(s ?? '')
    .replace(/\ufeff/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u2028/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();

function findUserDataDir(env = process.env) {
  const home = homedir();
  const roots = [
    env.TELEAGENT_DATA_DIR,
    join(home, '.local', 'share', 'TeleAgent'),
    join(home, 'Library', 'Application Support', 'TeleAgent'),
    env.APPDATA ? join(env.APPDATA, 'TeleAgent') : '',
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'TeleAgent') : '',
    join(home, '.config', 'TeleAgent'),
  ].filter(Boolean);
  for (const root of roots) {
    try {
      if (fs.existsSync(join(root, 'teleagent.db'))) return root;
      const owner = JSON.parse(fs.readFileSync(join(root, 'current-owner.json'), 'utf8'))?.ownerDir;
      const dir = owner ? join(root, 'users', owner) : '';
      if (dir && fs.existsSync(join(dir, 'teleagent.db'))) return dir;
    } catch {}
  }
  throw new Error('TeleAgent teleagent.db not found');
}

function errMessage(err) {
  if (!err) return '';
  if (typeof err === 'string') return err.slice(0, 300);
  return String(err?.data?.message || err?.message || err?.error || JSON.stringify(err)).slice(0, 300);
}

export class SessionStore {
  constructor() {
    const dir = findUserDataDir();
    this.db = new DatabaseSync(join(dir, 'teleagent.db'), { readOnly: true });
    try {
      this.ais = new DatabaseSync(join(dir, 'ais', 'ais.db'), { readOnly: true });
    } catch {
      this.ais = null;
    }
  }

  close() {
    try {
      this.db.close();
    } catch {}
    try {
      this.ais?.close();
    } catch {}
  }

  findSubmitted({
    sinceMs,
    prompt,
    claimedMsgIds = new Set(),
    claimedSessionIds = new Set(),
    strictFirst = true,
  }) {
    const rows = this.db
      .prepare(
        `SELECT m.id AS mid, m.session_id AS sid, m.time_created AS tc
         FROM message m JOIN session s ON s.id = m.session_id
         WHERE m.time_created >= ? AND s.parent_id IS NULL
           AND json_extract(m.data, '$.role') = 'user'
           AND (
             ? = 0 OR NOT EXISTS (
               SELECT 1 FROM message m2
               WHERE m2.session_id = s.id AND json_extract(m2.data, '$.role') = 'user'
                 AND (m2.time_created < m.time_created OR (m2.time_created = m.time_created AND m2.rowid < m.rowid))
             )
           )
         ORDER BY m.time_created ASC, m.rowid ASC`,
      )
      .all(sinceMs - 5000, strictFirst ? 1 : 0);
    const want = normText(prompt);
    const partStmt = this.db.prepare(
      "SELECT data FROM part WHERE message_id = ? AND json_extract(data, '$.type') = 'text'",
    );
    for (const r of rows) {
      if (claimedMsgIds.has(r.mid) || claimedSessionIds.has(r.sid)) continue;
      const texts = partStmt
        .all(r.mid)
        .map((p) => {
          try {
            return JSON.parse(p.data)?.text;
          } catch {
            return '';
          }
        })
        .filter((t) => typeof t === 'string');
      if (texts.some((t) => normText(t) === want)) {
        return { sessionId: r.sid, userMessageId: r.mid, userTime: Number(r.tc), prompt };
      }
    }
    return null;
  }

  isSessionStartedBy(sessionId, userMessageId) {
    const r = this.db
      .prepare(
        "SELECT id FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'user' ORDER BY time_created ASC, rowid ASC LIMIT 1",
      )
      .get(sessionId);
    return Boolean(r && r.id === userMessageId);
  }

  execRow(sessionId, userMessageId) {
    if (!this.ais) return null;
    try {
      const ex = this.ais
        .prepare(
          'SELECT state, user_message_id, failure_code, failure_detail FROM execution_latest WHERE session_id = ?',
        )
        .get(sessionId);
      if (!ex) return null;
      if (ex.user_message_id && userMessageId && ex.user_message_id !== userMessageId) return null;
      return ex;
    } catch {
      return null;
    }
  }

  turnSnapshot({ sessionId, userMessageId, userTime = 0 }) {
    const msgs = this.db
      .prepare(
        "SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' AND time_created >= ? ORDER BY time_created ASC, rowid ASC",
      )
      .all(sessionId, Number(userTime || 0) - 2000)
      .map((m) => {
        try {
          const d = JSON.parse(m.data);
          return { id: m.id, tu: Number(m.time_updated) || 0, tc: Number(m.time_created) || 0, d };
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const allCompleted = msgs.length > 0 && msgs.every((m) => m.d.time?.completed != null);
    const maxTu = msgs.reduce((a, m) => Math.max(a, m.tu), 0);
    const tokensOut = msgs.reduce((a, m) => a + Number(m.d.tokens?.output || 0), 0);
    const last = msgs[msgs.length - 1];
    const lastFinish = last?.d.finish || '';
    const msgErr =
      [...msgs]
        .reverse()
        .map((m) => errMessage(m.d.error))
        .find(Boolean) || '';
    const ex = this.execRow(sessionId, userMessageId);
    const marker = `${maxTu}:${msgs.length}:${tokensOut}:${ex?.state || 'none'}`;

    if (ex) {
      if (ex.state === 'completed') {
        return { active: false, done: true, failed: false, allCompleted, marker, maxTu, reason: '' };
      }
      if (STOP_EX_STATES.has(ex.state)) {
        const reason =
          msgErr ||
          (ex.state === 'cancelled' && ex.failure_detail ? ex.failure_detail : '') ||
          String(
            ex.failure_detail ||
              ex.failure_code ||
              (ex.state === 'cancelled' ? '任务已取消或暂停' : '任务失败'),
          ).slice(0, 300);
        return { active: false, done: false, failed: true, allCompleted, marker, maxTu, reason };
      }
      const active = ACTIVE_EX_STATES.has(ex.state) || ex.state === 'running';
      return {
        active: active || !allCompleted,
        done: false,
        failed: false,
        allCompleted,
        marker,
        maxTu,
        reason: '',
      };
    }

    const done = allCompleted && ['stop', 'length'].includes(lastFinish) && Date.now() - maxTu > 2000;
    if (!done && allCompleted && msgErr) {
      return { active: false, done: false, failed: true, allCompleted, marker, maxTu, reason: msgErr };
    }
    return { active: !done, done, failed: false, allCompleted, marker, maxTu, reason: '' };
  }

  markdownForSession(sessionId) {
    const msgs = this.db
      .prepare(
        "SELECT id, data FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created ASC, rowid ASC",
      )
      .all(sessionId);
    const partStmt = this.db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY rowid ASC');
    const groups = [];
    for (const m of msgs) {
      let finish = '';
      try {
        finish = JSON.parse(m.data)?.finish || '';
      } catch {}
      const texts = [];
      for (const p of partStmt.all(m.id)) {
        try {
          const d = JSON.parse(p.data);
          if (d?.type === 'text' && typeof d.text === 'string' && d.text.trim()) texts.push(d.text.trim());
        } catch {}
      }
      if (texts.length) groups.push({ finish, text: texts.join('\n\n') });
    }
    for (let i = groups.length - 1; i >= 0; i--) {
      if (groups[i].finish === 'stop' || groups[i].finish === 'length') return groups[i].text;
    }
    if (groups.length) return groups[groups.length - 1].text;
    return groups.map((g) => g.text).join('\n\n');
  }

  sessionTitle(sessionId) {
    const r = this.db.prepare('SELECT title FROM session WHERE id = ?').get(sessionId);
    return r ? String(r.title || '') : '';
  }

  hasSession(sessionId) {
    return Boolean(this.db.prepare('SELECT 1 AS x FROM session WHERE id = ?').get(sessionId));
  }

  execState(sessionId) {
    if (!this.ais) return null;
    const r = this.ais.prepare('SELECT state FROM execution_latest WHERE session_id = ?').get(sessionId);
    return r ? String(r.state || '') : null;
  }

  sessionMarkers(sessionId) {
    const rows = this.db
      .prepare(
        "SELECT p.data AS pdata FROM message m JOIN part p ON p.message_id = m.id WHERE m.session_id = ? AND json_extract(p.data, '$.type') = 'text' ORDER BY m.time_created ASC",
      )
      .all(sessionId);
    const texts = [];
    for (const r of rows) {
      try {
        const s = String(JSON.parse(r.pdata)?.text || '').replace(/<[^>]+>/g, ' ');
        if (!/Create a concise title for an AI/i.test(s)) texts.push(s);
      } catch {}
    }
    texts.sort((a, b) => b.length - a.length);
    const out = new Set();
    for (const t of texts.slice(0, 6)) {
      const s = t.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
      if (s.length < 12) continue;
      const mid = Math.max(0, Math.floor(s.length / 2) - 12);
      for (const frag of [s.slice(0, 24), s.slice(mid, mid + 24), s.slice(-24)]) {
        if (frag.length >= 12) out.add(frag);
      }
      if (out.size >= 12) break;
    }
    return [...out];
  }

  resolveSessionIds(sessionIds) {
    const out = [];
    const stmt = this.db.prepare('SELECT title, parent_id FROM session WHERE id = ?');
    for (const raw of sessionIds) {
      const id = String(raw || '').trim();
      if (!id) continue;
      const r = stmt.get(id);
      if (!r || r.parent_id) out.push({ id, error: `session "${id}" not found` });
      else out.push({ id, title: String(r.title || ''), ok: true });
    }
    return out;
  }

  sessionIdsForPrompts(prompts, { sinceMs = 0 } = {}) {
    const wants = prompts.map((p) => normText(p));
    const rows = this.db
      .prepare(
        "SELECT m.session_id AS sid, p.data AS pdata FROM message m JOIN part p ON p.message_id = m.id WHERE json_extract(m.data, '$.role') = 'user' AND json_extract(p.data, '$.type') = 'text' AND m.time_created >= ? ORDER BY m.time_created ASC, m.rowid ASC, p.rowid ASC LIMIT 5000",
      )
      .all(sinceMs);
    const used = new Set();
    const out = [];
    for (const w of wants) {
      const hit = rows.find((row) => {
        if (used.has(row.sid)) return false;
        try {
          const t = normText(JSON.parse(row.pdata)?.text);
          return t === w || (w.length >= 16 && t.endsWith(w));
        } catch {
          return false;
        }
      });
      if (hit) {
        used.add(hit.sid);
        out.push(hit.sid);
      }
    }
    return out;
  }
}
