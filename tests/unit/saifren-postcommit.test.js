import {afterEach, describe, expect, it, vi} from 'vitest';
import {inspectResponse} from '../../open-sse/services/responseContract.js';

const encoder = new TextEncoder();
const frame = delta => `data: ${JSON.stringify({choices:[{delta,finish_reason:null}]})}\n\n`;
const content = frame({content:'synthetic OK'});
const sse = body => new Response(body, {headers:{'content-type':'text/event-stream'}});
afterEach(()=>vi.useRealTimers());

describe('post-commit stream boundary regressions',()=>{
 it('accepts a valid terminal without waiting for upstream EOF',async()=>{
  let cancelled=false;
  const stream=new ReadableStream({start(c){c.enqueue(encoder.encode(content+'data: [DONE]\n\n'));},cancel(){cancelled=true;}});
  const outcomes=[];
  const response=await inspectResponse(sse(stream),{timeoutMs:10,onOutcome:o=>outcomes.push(o)});
  const raw=await response.text();
  expect(raw).not.toContain('event: error');expect(raw.match(/data: \[DONE\]/g)).toHaveLength(1);
  expect(outcomes.at(-1)).toMatchObject({outcome:'success',committed:true});expect(cancelled).toBe(true);
 });
 it('preserves transport status and bounded cause evidence across two inspections',async()=>{
  const stream=new ReadableStream({start(c){c.enqueue(encoder.encode(content));setTimeout(()=>c.error(new TypeError('private detail must not be logged',{cause:Object.assign(new Error('private socket detail'),{code:'UND_ERR_SOCKET'})})),0);}});
  const upstream=[];const outer=[];
  const first=await inspectResponse(sse(stream),{onOutcome:o=>upstream.push(o)});
  const final=await inspectResponse(first,{onOutcome:o=>outer.push(o)});
  const raw=await final.text();
  expect(raw).toContain('stream_transport_error');
  expect(upstream.at(-1)).toMatchObject({status:502,category:'TRANSIENT_NETWORK_ERROR',committed:true,transportCode:'UND_ERR_SOCKET',terminalSeen:false,lastEventKind:'text_delta'});
  expect(outer.at(-1)).toMatchObject({status:502,category:'TRANSIENT_NETWORK_ERROR',committed:true});
  expect(JSON.stringify(upstream)).not.toContain('private');
 });
 it('does not impose an output-only timeout while raw heartbeats keep the stream alive',async()=>{
  vi.useFakeTimers();let interval;let finish;
  const stream=new ReadableStream({start(c){c.enqueue(encoder.encode(frame({reasoning_content:'synthetic reasoning'})));interval=setInterval(()=>c.enqueue(encoder.encode(': ping\n\n')),5);finish=setTimeout(()=>{clearInterval(interval);c.enqueue(encoder.encode(content+'data: [DONE]\n\n'));c.close();},40);},cancel(){clearInterval(interval);clearTimeout(finish);}});
  const first=await inspectResponse(sse(stream),{timeoutMs:10});
  const outcomes=[];const second=await inspectResponse(first,{timeoutMs:10,onOutcome:o=>outcomes.push(o)});
  const consumed=second.text();await vi.advanceTimersByTimeAsync(60);const raw=await consumed;
  expect(raw).toContain(': ping');expect(raw).not.toContain('event: error');
  expect(outcomes.at(-1)).toMatchObject({outcome:'success',committed:true});
 });
 it('rejects data following a terminal inside the same uncommitted prefix',async()=>{
  const response=await inspectResponse(sse(content+'data: [DONE]\n\n'+content));
  expect(response.status).toBe(502);
 });
});
