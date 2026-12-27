import {it, expect} from "vitest";
import {AiBudgetLedger} from "@soirepo/review";
import {readRates,priceUsage} from "../../apps/worker/src/billing.js";
import {runExternalEngine} from "@soirepo/scanners";
const rates={AI_INPUT_MICROUSD_PER_1K:"100",AI_OUTPUT_MICROUSD_PER_1K:"500",AI_CACHED_INPUT_MICROUSD_PER_1K:"10",AI_CACHE_WRITE_MICROUSD_PER_1K:"125",DAILY_AI_BUDGET_USD:"0"};
it("charges disjoint cache hits, writes, regular input and output once, 0 means unlimited",()=>{
 const p=readRates(rates);
 expect(priceUsage(p,{input_tokens:3000,output_tokens:1000,input_tokens_details:{cached_tokens:1000,cache_write_tokens:1000}})).toBe(735);
 expect(priceUsage(p,{input_tokens:30,output_tokens:1,input_tokens_details:{cached_tokens:90}})).toBeNull();
 expect(()=>readRates({...rates,DAILY_AI_BUDGET_USD:""})).toThrow();
 expect(()=>readRates({...rates,AI_INPUT_MICROUSD_PER_1K:undefined})).toThrow();
 const mem=new AiBudgetLedger(0);
 mem.registerPrice("openai_responses","m",p);
 expect(mem.reserve({utc_day:"2026-12-27",provider:"openai_responses",model:"m",max_input_tokens:16000,max_output_tokens:3000,reservation_id:"first"}).ok).toBe(true);
});
it("keeps native scanner findings, redacts snippets and fails closed on unrecognized results",async()=>{
 const run=(data:unknown,exit_code=0)=>runExternalEngine("skillspector",{command:["skillspector"],imageDigest:"sha256:"+"a".repeat(64),sourceDir:"/scratch",runner:{async run(){return {stdout:JSON.stringify(data),stderr:"",exit_code,timed_out:false,duration_ms:1}}}});
 const issue={category:"Prompt Injection",severity:"HIGH",confidence:0.8,id:"P1",location:{file:"SKILL.md",start_line:3},description:"CANARY"};
 const valid=await run({issues:[issue]});
 expect(valid.findings[0]).toMatchObject({category:"prompt_injection",severity:"high",file:"SKILL.md",lines:{start:3,end:3}});
 expect(JSON.stringify(valid)).not.toContain("CANARY");
 for(const data of [{},{issues:[{}]},{issues:[],execution_successful:false},{issues:[{...issue,category:"unknown"}]}])expect((await run(data)).summary.status).toBe("failed");
 expect((await run({issues:[issue]},125)).summary.status).toBe("failed");
 const trigger=await run({issues:[{category:"Trigger Abuse",severity:"LOW",confidence:0.75,id:"TR1",location:{file:"SKILL.md",start_line:1}}]});
 expect(trigger.summary.status).toBe("ok");
 expect(trigger.findings[0]?.category).toBe("prompt_injection");
});
