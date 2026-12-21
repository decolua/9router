import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { inspectResponse } from '../../open-sse/services/responseContract.js';
import { handleComboChat, resetComboRotation } from '../../open-sse/services/combo.js';
import { createPassthroughStreamWithLogger } from '../../open-sse/utils/stream.js';
import { requestShape } from '../../open-sse/services/requestTrace.js';

const frame = p => `data: ${JSON.stringify(p)}\n\n`;
const content = frame({ choices: [{ delta: { content: 'OK' }, finish_reason: null }] });
const finish = frame({ choices: [{ delta: {}, finish_reason: 'stop' }] });
const sse = s => new Response(s, { headers: { 'content-type': 'text/event-stream' } });
const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { headers: { 'content-type': 'application/json' } });

describe('SAIFREN response contract', () => {
  it.each([
    ['JSON error', () => new Response('{"error":{"code":"invalid_request","param":"tools"}}', { headers: { 'content-type': 'application/json' } }), 400],
    ['SSE error', () => sse('event: error\ndata: {"error":{"code":"invalid_request"}}\n\n'), 400],
    ['empty SSE', () => sse(''), 502],
    ['DONE-only SSE', () => sse('data: [DONE]\n\n'), 502],
    ['malformed SSE', () => sse('data: not-json\n\n'), 502],
    ['unfinished role-only SSE', () => sse(frame({choices:[{delta:{role:'assistant'}}]})), 502],
  ])('rejects %s before success', async (_, fixture, status) => {
    const events = []; const r = await inspectResponse(fixture(), { onOutcome: e => events.push(e) });
    expect(r.status).toBe(status); expect(events).toHaveLength(1); expect(events[0].outcome).toBe('error');
  });
  it('preserves business code and rejected field', async () => {
    const r = await inspectResponse(new Response('{"error":{"code":"unsupported_parameter","param":"thinking"}}', { headers:{'content-type':'application/json'} }));
    expect((await r.json()).error).toMatchObject({code:'unsupported_parameter',param:'thinking'});
  });
  it('records success only after valid terminal stream consumption', async () => {
    const events = []; const r = await inspectResponse(sse(content + finish + 'data: [DONE]\n\n'), { onOutcome: e => events.push(e) });
    expect(events).toHaveLength(0); expect(await r.text()).toContain('OK'); expect(events).toEqual([{outcome:'success',committed:true}]);
  });
  it('preserves tool-call frames', async () => {
    const tool = frame({choices:[{delta:{tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'echo',arguments:'{}'}}]}}]});
    const r = await inspectResponse(sse(tool + finish + 'data: [DONE]\n\n')); expect(await r.text()).toContain('call_1');
  });
  it('late interruption is terminal and cannot replay a tool call', async () => {
    resetComboRotation(); let attempts=0; const outcomes=[];
    const r = await handleComboChat({body:{},models:['mock/a','mock/b'],comboName:'late',autoSwitch:false,
      log:{ info(){},warn(){} }, handleSingleModel:async()=>{attempts++;return sse(content);} });
    const raw=await r.text(); expect(raw).toContain('stream failed after output commit'); expect(attempts).toBe(1);
  });
  it('explicit policy refusal cannot select another member', async () => {
    resetComboRotation(); let attempts=0;
    const r = await handleComboChat({body:{},models:['mock/a','mock/b'],comboName:'policy',autoSwitch:false,
      log:{info(){},warn(){}},handleSingleModel:async()=>{attempts++;return new Response('{"error":{"type":"provider_policy","code":"policy_violation"}}',{status:403,headers:{'content-type':'application/json'}});} });
    expect(r.status).toBe(403); expect(attempts).toBe(1);
  });
  it('empty precommit stream can use a healthy alternate without claiming first-member success', async()=>{
    resetComboRotation();let attempts=0;const logs=[];
    const r=await handleComboChat({body:{},models:['mock/a','mock/b'],comboName:'empty',autoSwitch:false,log:{info:(...a)=>logs.push(a.join(' ')),warn(){}},handleSingleModel:async()=>++attempts===1?sse(''):ok()});
    expect(r.status).toBe(200);expect(attempts).toBe(2);expect(logs.join('\n')).not.toContain('Model mock/a succeeded');
  });
  it('deduplicates exact DONE sentinels, including the serializer flush',async()=>{
    const source=sse(content+finish+'data: [DONE]\n\ndata: [DONE]\n\n');
    const transform=createPassthroughStreamWithLogger('fixture',null,'mock');
    const raw=await new Response(source.body.pipeThrough(transform)).text();
    expect(raw.match(/data: \[DONE\]/g)).toHaveLength(1);
  });
  it('fingerprints structural features without prompt or tool argument content',()=>{
    const shape=requestShape({model:'mock',messages:[{role:'user',content:'PRIVATE_PROMPT'}],tools:[{function:{description:'SECRET'}}]});
    expect(JSON.stringify(shape)).not.toMatch(/PRIVATE_PROMPT|SECRET/);expect(shape.fingerprint).toHaveLength(64);
  });
});


describe('SSE frame boundaries',()=>{
 it('handles CRLF split across byte chunks',async()=>{
  const raw=(content+finish+'data: [DONE]\n\n').replaceAll('\n','\r\n');const encoder=new TextEncoder();
  const source=new ReadableStream({start(c){for(const ch of raw)c.enqueue(encoder.encode(ch));c.close();}});
  const r=await inspectResponse(new Response(source,{headers:{'content-type':'text/event-stream'}}));expect(await r.text()).toContain('OK');
 });
 it('keeps a top-level business error code',async()=>{
  const r=await inspectResponse(sse(frame({code:'invalid_request',message:'Invalid request'})));expect(r.status).toBe(400);expect((await r.json()).error.code).toBe('invalid_request');
 });
});


it('preserves a terminal error through the real passthrough serializer', async()=>{
 const outcomes=[];const upstream=await inspectResponse(sse(content));
 const transformed=new Response(upstream.body.pipeThrough(createPassthroughStreamWithLogger('fixture',null,'mock')),{headers:{'content-type':'text/event-stream'}});
 const final=await inspectResponse(transformed,{onOutcome:e=>outcomes.push(e)});
 expect(await final.text()).toContain('stream failed');expect(outcomes.at(-1).outcome).toBe('error');
});

it('serializes the exact previously captured vy tool stream with one terminal marker',async()=>{
 const raw=fs.readFileSync(new URL('../fixtures/saifren-vy-duplicate-done.sse',import.meta.url),'utf8');
 expect(raw.match(/data: \[DONE\]/g)).toHaveLength(2);
 const output=await new Response(sse(raw).body.pipeThrough(createPassthroughStreamWithLogger('fixture',null,'deepseek-v4.1'))).text();
 expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);expect(output).toContain('echo');
});
