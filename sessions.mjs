#!/usr/bin/env node
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const configFile = process.env.CUT_BRIDGE_FILE || join(homedir(), '.config', 'cut', 'bridge.json');

async function call(path, method = 'GET', body) {
  const { port, key } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    console.error(data?.error?.message || `cut bridge HTTP ${r.status}`);
    process.exit(1);
  }
  return data;
}

const [cmd = 'help', ...rest] = process.argv.slice(2);

if (cmd === 'list') {
  const data = await call('/v1/sessions');
  console.log(`Groups: ${data.groups.map((g) => `${g.name} (${g.count})`).join(', ')}`);
  console.log('Visible sidebar sessions:');
  for (const s of data.sessions) {
    console.log(`  [${s.group}] ${s.title}${s.status ? ' — ' + s.status : ''}`);
  }
} else if ((cmd === 'delete' || cmd === 'delete-ids') && rest.length) {
  const body = cmd === 'delete' ? { titles: rest } : { sessionIds: rest };
  const data = await call('/v1/sessions/delete', 'POST', body);
  console.log(`Deleted (${data.deleted.length}): ${data.deleted.join(' | ') || '(none)'}`);
  for (const f of data.failed) console.log(`Failed: ${f.title} — ${f.error}`);
  console.log(`Groups: ${data.groups.map((g) => `${g.name} (${g.count})`).join(', ')}`);
  if (data.failed.length) process.exitCode = 1;
} else {
  console.log(`Usage:
  node sessions.mjs list                           # list visible sidebar sessions and group counts
  node sessions.mjs delete <title> [title ...]      # delete only the specified exact sidebar titles
  node sessions.mjs delete-ids <sid> [sid ...]      # delete by explicit sessionIds (must have unique title)

All commands talk HTTP to the cut bridge (cut.app on macOS), so this script itself needs no Accessibility permission.
Deletion only ever touches explicitly listed titles or sessionIds; batch/empty-target deletion is disabled.`);
  if (cmd !== 'help') process.exitCode = 2;
}
