import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const requestTrace = new AsyncLocalStorage();
export const safeIdentifier = v => typeof v === 'number' ? v : typeof v === 'string' && /^[a-zA-Z0-9_.$:/\[\]-]{1,160}$/.test(v) ? v : undefined;
export function requestShape(body = {}) {
  const shape = { fields: Object.fromEntries(Object.entries(body).slice(0, 128).map(([k,v]) => [k, Array.isArray(v) ? 'array' : typeof v])),
    roles: (body.messages || []).slice(0, 64).map(m => ({ role: safeIdentifier(m.role), bytes: Buffer.byteLength(JSON.stringify(m.content ?? '')), toolCalls: m.tool_calls?.length || 0 })),
    tools: body.tools?.length || 0, stream: body.stream === true, reasoning: !!(body.thinking || body.reasoning || body.reasoning_effort || body.enable_thinking),
    structuredOutput: !!body.response_format, outputBudget: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens,
    messageCount: body.messages?.length || 0, contextTokenEstimateMethod: "serialized_bytes/4; not admission proof",
    contextBytes: Buffer.byteLength(JSON.stringify(body.messages || body.input || body.contents || [])) };
  return { ...shape, fingerprint: createHash('sha256').update(JSON.stringify(shape)).digest('hex') };
}
export function trace(event, fields = {}, context = requestTrace.getStore()) {
  if (process.env.NINEROUTER_FORENSIC_TRACE !== '1' || !context) return;
  try {
    const dir = process.env.NINEROUTER_TRACE_DIR;
    if (!dir || !path.isAbsolute(dir)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'upstream.jsonl');
    if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) {
      for (let i = 2; i >= 1; i--) { const src = i === 1 ? file : `${file}.1`; const dst = `${file}.${i}`; if (fs.existsSync(src)) fs.renameSync(src, dst); }
    }
    // Call sites supply only structural metadata and constrained identifiers.
    const line = JSON.stringify({ at: new Date().toISOString(), ...context, event, ...fields });
    if (Buffer.byteLength(line) <= 16384) fs.appendFileSync(file, line + '\n', { mode: 0o600 });
  } catch { /* diagnostics must never fail a request */ }
}
export async function tracedRequest(request, operation) {
  const context = { traceId: randomUUID(), clientRequestId: safeIdentifier(request?.headers?.get?.('x-request-id')) };
  return requestTrace.run(context, async () => {
    const response = await operation();
    trace('router_response', { status: response.status }, context);
    const headers = new Headers(response.headers);
    headers.set('x-9r-request-id', context.traceId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  });
}
