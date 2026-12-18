import { it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { requestTrace, trace, requestShape, tracedRequest } from '../../open-sse/services/requestTrace.js';
import { eligibleModels } from '../../open-sse/services/verifiedEligibility.js';

const root=fs.mkdtempSync(path.join(process.env.DATA_DIR || os.tmpdir(),'trace-eligibility-'));
fs.mkdirSync(root,{recursive:true});
afterEach(()=>{delete process.env.NINEROUTER_FORENSIC_TRACE;delete process.env.NINEROUTER_TRACE_DIR;delete process.env.NINEROUTER_VERIFIED_CAPABILITIES;});
it('traces structure and shared identity without prompt/credential fields',async()=>{
 process.env.NINEROUTER_FORENSIC_TRACE='1';process.env.NINEROUTER_TRACE_DIR=root;
 const r=await tracedRequest(new Request('http://localhost/v1/chat/completions',{headers:{'x-request-id':'client-fixture','authorization':'Bearer PRIVATE_TOKEN'}}),()=>requestTrace.run({...requestTrace.getStore(),member:'fixture/a',attempt:1},async()=>{
   trace('executor_response',{shape:requestShape({messages:[{role:'user',content:'PRIVATE_PROMPT'}]})});return new Response('{}');
 }));
 const rows=fs.readFileSync(path.join(root,'upstream.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 const own=rows.filter(x=>x.traceId===r.headers.get('x-9r-request-id'));expect(own).toHaveLength(2);expect(own[0]).toMatchObject({member:'fixture/a',clientRequestId:'client-fixture'});
 expect(JSON.stringify(own)).not.toMatch(/PRIVATE_PROMPT|PRIVATE_TOKEN|authorization/);
});
it('clones immutable upstream headers before adding correlation',async()=>{
 const original=await fetch('data:application/json,{}');
 const r=await tracedRequest(new Request('http://localhost'),async()=>original);expect(r.headers.get('x-9r-request-id')).toBeTruthy();expect(await r.text()).toBe('{}');
});
it('requires explicit measured support when an eligibility profile is active',()=>{
 const file=path.join(root,'profile.json');fs.writeFileSync(file,JSON.stringify({combos:{synthetic:{'fixture/a':{evidence:'local-tool-control',text:true,tools:true,toolContinuation:true,streaming:true,maxOutput:1024,maxContextBytes:4096}}}}));
 process.env.NINEROUTER_VERIFIED_CAPABILITIES=file;
 const base={stream:true,messages:[{role:'user',content:'OK'}],tools:[{}],max_tokens:1024};
 expect(eligibleModels(['fixture/b','fixture/a'],base,'synthetic')).toEqual(['fixture/a']);
 for(const extra of [{max_tokens:2048},{reasoning_effort:'high'},{tools:[{},{}]},{response_format:{type:'json_schema'}},{messages:[{role:'user',content:'x'.repeat(5000)}]}])expect(eligibleModels(['fixture/a'],{...base,...extra},'synthetic')).toEqual([]);
});
it('does not alter unrelated combos or guess capability from a model name',()=>{
 expect(eligibleModels(['fixture/a','fixture/b'],{tools:[{}]},'unconfigured')).toEqual(['fixture/a','fixture/b']);
});
