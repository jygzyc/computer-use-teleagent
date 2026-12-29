const estimate = (s) => Math.ceil(Buffer.byteLength(String(s ?? ''), 'utf8') / 4);

export function completion(model, text) {
  return {
    id: `chatcmpl-cua-${Math.random().toString(36).slice(2)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: estimate(text),
      completion_tokens: estimate(text),
      total_tokens: estimate(text) * 2,
    },
  };
}

export function errorBody(message, type = 'server_error') {
  return { error: { message: String(message), type } };
}

// Standard OpenAI chat.completion.chunk SSE body, emitted once the reply is ready.
export function sseBody(model, text, includeUsage = false) {
  const id = `chatcmpl-cua-${Math.random().toString(36).slice(2)}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let out = chunk({ role: 'assistant', content: '' });
  if (text) out += chunk({ content: text });
  out += chunk({}, 'stop');
  if (includeUsage) {
    out += `data: ${JSON.stringify({ id, created, model, object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: estimate(text), completion_tokens: estimate(text), total_tokens: estimate(text) * 2 } })}\n\n`;
  }
  return out + 'data: [DONE]\n\n';
}
