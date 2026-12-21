// Inspect before committing output; after commit failures are terminal, never replayed.
import { safeIdentifier } from './requestTrace.js';

export function errorEvidence(payload = {}, status = 400) {
  const e = payload.error || payload;
  const code = safeIdentifier(e.code ?? e.type);
  const policy = /policy|safety|content_filter/.test(`${e.code || ''} ${e.type || ''}`.toLowerCase());
  const quota = /quota|rate_limit|insufficient_balance/.test(`${e.code || ''} ${e.type || ''}`.toLowerCase());
  // A second observer must not turn our terminal transport error into a 400.
  const transport = e.type === 'TRANSIENT_NETWORK_ERROR' && ['stream_transport_error', 'stream_inspection_timeout'].includes(code);
  const unavailable = e.type === 'UPSTREAM_UNAVAILABLE';
  if ((transport || unavailable) && status < 500) status = 502;
  const category = policy ? 'PROVIDER_POLICY_REFUSAL' : quota ? 'ACCOUNT_QUOTA' : transport ? 'TRANSIENT_NETWORK_ERROR' : status === 401 ? 'AUTHENTICATION_FAILURE' : status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'REQUEST_INVALID';
  return { code, parameter: safeIdentifier(e.param ?? e.parameter), category, status: policy ? 403 : quota ? 429 : status };
}
export function contractError(evidence, onOutcome) {
  onOutcome?.({ outcome: 'error', ...evidence });
  return new Response(JSON.stringify({ error: { message: 'Upstream response rejected; inspect request trace for attribution.', code: evidence.code || 'invalid_upstream_response', type: evidence.category, param: evidence.parameter } }),
    { status: evidence.status || 502, headers: { 'content-type': 'application/json' } });
}
export function isPolicyResponse(body) { return errorEvidence(body).category === 'PROVIDER_POLICY_REFUSAL'; }

export async function inspectResponse(response, { onOutcome, maxPrefix = 65536, timeoutMs = 30000 } = {}) {
  if (!response.ok) return response;
  const type = response.headers?.get?.('content-type') || '';
  if (!type.includes('text/event-stream')) {
    if (!type.includes('json')) return response;
    let json;
    try {
      const clone = typeof response.clone === 'function' ? response.clone() : response;
      if (typeof clone?.json !== 'function') return response;
      json = await clone.json();
    } catch {
      return contractError({ status: 502, code: 'malformed_json', category: 'UPSTREAM_UNAVAILABLE' }, onOutcome);
    }
    if (json?.error || json?.type === 'error' || (json?.code && json?.message && !json?.choices)) return contractError(errorEvidence(json), onOutcome);
    const completion = json?.data?.choices ? json.data : json;
    const valid = completion?.choices?.some(c => c.message || c.text !== undefined) || Array.isArray(completion?.content) || Array.isArray(json?.output) || Array.isArray(json?.candidates) || json?.response?.candidates;
    if (!valid) return contractError({ status: 502, code: 'invalid_completion', category: 'UPSTREAM_UNAVAILABLE' }, onOutcome);
    onOutcome?.({ outcome: 'success' });
    return response;
  }
  const reader = response.body?.getReader?.();
  if (!reader) return contractError({ status: 502, code: 'empty_stream', category: 'UPSTREAM_UNAVAILABLE' }, onOutcome);
  let buffer = '', prefix = '', committed = false, terminal = false, sawFinish = false, failure = null, notified = false;
  let firstByteAt = null, lastByteAt = null, lastEventAt = null, lastEventKind = null, bytesRead = 0, frameCount = 0;
  const committedKinds = new Set();
  const failureContext = () => ({ firstByteAt, lastByteAt, lastEventAt, lastEventKind, bytesRead, frameCount, terminalSeen: terminal, committedKinds: [...committedKinds] });
  const transportFailure = error => ({ status: 502, code: error?.message === 'inspection_timeout' ? 'stream_inspection_timeout' : 'stream_transport_error', category: 'TRANSIENT_NETWORK_ERROR',
    termination: error?.message === 'inspection_timeout' ? 'inspection_timeout' : 'read_exception', transportName: safeIdentifier(error?.name), transportCode: safeIdentifier(error?.code ?? error?.cause?.code) });
  const decoder = new TextDecoder();
  const notify = value => { if (!notified) { notified = true; onOutcome?.(value); } };
  const process = text => {
    buffer = (buffer + text).replace(/\r\n/g, '\n');
    let output = '';
    while (buffer.includes('\n\n')) {
      const end = buffer.indexOf('\n\n'); const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const name = event.split('\n').find(l => l.startsWith('event:'))?.slice(6).trim();
      const data = event.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      frameCount++; lastEventAt = new Date().toISOString();
      if (!data) { lastEventKind = 'heartbeat'; output += event + '\n\n'; continue; }
      if (data === '[DONE]') { if (terminal) continue; terminal = true; lastEventKind = 'done'; output += event + '\n\n'; continue; }
      let p; try { p = JSON.parse(data); } catch { failure = { status: 502, code: 'malformed_sse', category: 'UPSTREAM_UNAVAILABLE' }; break; }
      if (p.error || (p.code && p.message && !p.choices) || name === 'error' || p.type === 'error' || p.type === 'response.failed') { failure = errorEvidence(p.response?.error ? { error: p.response.error } : p); break; }
      if (terminal) { failure = { status: 502, code: 'data_after_terminal', category: 'UPSTREAM_UNAVAILABLE' }; break; }
      const d = p.choices?.[0]?.delta;
      lastEventKind = d?.tool_calls?.length ? 'tool_call_delta' : d?.content ? 'text_delta' : d?.reasoning_content ? 'reasoning_delta' : p.choices?.[0]?.finish_reason ? 'finish_reason' : 'other';
      if (d?.tool_calls?.length) committedKinds.add('tool');
      if (d?.content) committedKinds.add('text');
      if (d?.reasoning_content) committedKinds.add('reasoning');
      const finish = p.choices?.some(c => c.finish_reason) || (p.type === 'message_delta' && p.delta?.stop_reason) || p.candidates?.some(c => c.finishReason) || p.type === 'response.completed' || p.type === 'response.incomplete';
      if (finish) sawFinish = true;
      const fcItem = p.type === 'response.output_item.added' && (p.item?.type === 'function_call' || p.item?.type === 'custom_tool_call');
      if ((d && (d.content || d.reasoning_content || d.tool_calls?.length)) || p.delta?.text || p.delta?.partial_json || p.type === 'response.output_text.delta' || p.type === 'response.function_call_arguments.delta' || fcItem || p.content_block?.type === 'tool_use' || p.candidates?.length) committed = true;
      if (p.type === 'message_stop' || p.type === 'response.completed' || p.type === 'response.incomplete' || p.candidates?.some(c => c.finishReason)) terminal = true;
      output += event + '\n\n';
    }
    if (Buffer.byteLength(buffer) > maxPrefix) { failure = { status: 502, code: "sse_event_limit", category: "UPSTREAM_UNAVAILABLE" }; buffer = ""; }
    return output;
  };
  async function read() {
    let timer;
    try {
      // Post-commit liveness belongs to the existing raw-stream watchdog. An
      // output observer must not abort healthy reasoning/heartbeat intervals.
      const result = committed ? await reader.read() : await Promise.race([reader.read(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('inspection_timeout')), timeoutMs); })]);
      if (!result.done) { const now = new Date().toISOString(); firstByteAt ??= now; lastByteAt = now; bytesRead += result.value.byteLength; }
      return result;
    }
    finally { clearTimeout(timer); }
  }
  try {
    while (!committed && !terminal && !failure) {
      const r = await read();
      if (r.done) { if (!committed && !sawFinish) failure = { status: 502, code: 'empty_or_incomplete_stream', category: 'UPSTREAM_UNAVAILABLE' }; break; }
      prefix += process(decoder.decode(r.value, { stream: true }));
      if (Buffer.byteLength(prefix + buffer) > maxPrefix) failure = { status: 502, code: 'stream_prefix_limit', category: 'UPSTREAM_UNAVAILABLE' };
    }
  } catch (error) { failure = transportFailure(error); }
  if (failure || (!committed && terminal && !sawFinish)) { void reader.cancel().catch(() => {}); return contractError(failure || { status: 502, code: 'empty_stream', category: 'UPSTREAM_UNAVAILABLE' }, notify); }
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(c) { if (prefix) c.enqueue(encoder.encode(prefix)); },
    async pull(c) {
      // Protocol completion does not require a physical connection close.
      if (terminal && !failure) { notify({ outcome: 'success', committed: true }); void reader.cancel().catch(() => {}); c.close(); return; }
      try {
        while (true) {
          const r = await read();
          if (r.done) { if ((!terminal && !sawFinish) || buffer.trim()) failure = { status: 502, code: 'incomplete_stream', category: 'UPSTREAM_UNAVAILABLE' }; break; }
          const output = process(decoder.decode(r.value, { stream: true }));
          if (output) c.enqueue(encoder.encode(output));
          if (failure) break;
          if (terminal) { notify({ outcome: 'success', committed: true }); void reader.cancel().catch(() => {}); c.close(); return; }
          if (output) return;
        }
      } catch (error) { failure = transportFailure(error); }
      if (failure) { notify({ outcome: 'error', committed: true, ...failure, ...failureContext() }); c.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ error: { message: 'Upstream stream failed after output commit', code: failure.code, type: failure.category, status: failure.status, retryable: false, streamOutputCommitted: true } })}\n\n`)); void reader.cancel().catch(() => {}); }
      else notify({ outcome: 'success', committed: true });
      c.close();
    },
    cancel(reason) { notify({ outcome: 'cancelled', committed }); return reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}
