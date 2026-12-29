export function contentText(content) {
  if (typeof content === 'string') return content.trim();
  if (content == null) return '';
  if (!Array.isArray(content)) throw new Error('Expected text content');
  return content
    .map((p) =>
      typeof p === 'string' ? p : p?.type === 'text' || p?.type === 'input_text' ? String(p.text ?? '') : '',
    )
    .join('\n')
    .trim();
}

// Flatten an OpenAI chat request into one plain-text prompt for a desktop agent.
export function flatten(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages) || !messages.length) throw new Error('Expected messages');
  if (messages.length === 1 && messages[0].role === 'user') {
    const text = contentText(messages[0].content);
    if (text) return text;
    throw new Error('Empty prompt');
  }
  const parts = [];
  for (const m of messages) {
    if (!m || !['system', 'developer', 'user', 'assistant', 'tool'].includes(m.role)) continue;
    const role = m.role === 'developer' ? 'system' : m.role;
    const text = contentText(m.content);
    if (text) parts.push(`[${role}]\n${text}`);
  }
  const lastUser = [...messages]
    .reverse()
    .find((m) => m?.role === 'user' && !contentText(m.content).startsWith('<system-reminder>'));
  const question = lastUser ? contentText(lastUser.content) : contentText(messages.at(-1)?.content);
  const joined = parts.join('\n\n');
  if (joined.length <= 6000) return joined || question;
  return joined.slice(0, 3000) + '\n[...earlier context omitted...]\n' + question;
}

// Answer DSH's fixed title envelope locally without opening a desktop task.
export function localTitle(body) {
  if (body?.tools?.length || body?.cut_context === 'full') return;
  const [sys, user, extra] = body?.messages ?? [];
  if (extra || sys?.role !== 'system' || user?.role !== 'user') return;
  if (!contentText(sys.content).startsWith('Create a concise title for an AI coding-assistant session'))
    return;
  const input = contentText(user.content);
  const p = 'Generate the session title from this JSON array of human messages:\n';
  const u = 'Update the session title from this JSON object:\n';
  const prefix = input.startsWith(p) ? p : input.startsWith(u) ? u : null;
  if (!prefix) return;
  try {
    const data = JSON.parse(input.slice(prefix.length));
    const list = Array.isArray(data) ? data : data?.messages;
    const seed = String(data?.currentTitle || list?.[0]?.text || 'Session');
    return (
      seed
        .replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ')
        .trim()
        .split(/\s+/)
        .slice(0, 5)
        .join(' ') || 'Session'
    );
  } catch {
    return 'Session';
  }
}
