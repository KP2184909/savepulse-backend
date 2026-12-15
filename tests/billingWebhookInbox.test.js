"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBillingWebhookInbox } = require("../src/billingWebhookInbox");
const { createEtaxRuntime } = require("../src/etaxRuntime");
function fixture(processEvent = async () => {}) {
  const rows = new Map(); let time = 1000000, unavailable = false;
  const store = {
    async get(k) { return structuredClone(rows.get(k)); },
    async insert(k,v) { if (unavailable) throw Error("database_failed"); if(rows.has(k))return false; rows.set(k,structuredClone(v));return true; },
    async cas(k,version,v) { if(rows.get(k)?.version!==version)return false;rows.set(k,structuredClone(v));return true; },
    async billingWebhookRows(mode,account,summary) {return [...rows].filter(([key])=>!key.startsWith("billing-webhook-health:")).map(([key,value])=>({key,...value}));}
  };
  const options = {store,mode:"test",accountId:"acct_fixture",processEvent,now:()=>time};
  const inbox = createBillingWebhookInbox(options);
  const event = {id:"evt_queue",type:"customer.subscription.updated",livemode:false,data:{object:{id:"sub_fixture",email:"private@example.invalid",metadata:{secret:"not_saved"}}}};
  return {rows,store,options,inbox,event,advance:ms=>time+=ms,fail:value=>unavailable=value};
}
test("signed-ingress inbox persists minimal references before ack, rejects wrong mode and fails closed on storage outage", async()=>{
  let calls=0;const f=fixture(async()=>{calls++;});
  await assert.rejects(f.inbox.receive({...f.event,livemode:true}),/mode_mismatch/);
  f.fail(true);await assert.rejects(f.inbox.receive(f.event),/database_failed/);assert.equal(f.rows.size,0);
  f.fail(false);
  const results=await Promise.all(Array.from({length:5},()=>f.inbox.receive(f.event)));
  assert.equal(results.filter(x=>x.reason==="event_queued").length,1);
  assert.equal(f.rows.size,1);assert.equal(calls,0);
  assert.ok(!JSON.stringify([...f.rows]).includes("private@"));assert.ok(!JSON.stringify([...f.rows]).includes("not_saved"));
  assert.equal((await f.inbox.tick()).processed,1);assert.equal(calls,1);
  await f.inbox.tick();assert.equal(calls,1);
});
test("a stored live paid invoice reaches the tax queue after restart without retaining customer data", async () => {
  const { rows, store, options } = fixture();
  const env = { ETAX_ENABLED: "true", ETAX_MODE: "live", ETAX_START_AFTER: "2026-12-15T00:00:00Z" };
  const etax = createEtaxRuntime({ store, env, mode: "live" });
  const liveOptions = { ...options, mode: "live", processEvent: event => etax.enqueue(event, { email: "buyer@example.invalid" }) };
  const inbox = createBillingWebhookInbox(liveOptions);
  const invoice = {
    id: "evt_paid_invoice",
    type: "invoice.paid",
    livemode: true,
    created: Date.parse("2026-12-15T04:49:54Z") / 1000,
    data: { object: { id: "in_paid_invoice", subscription: "sub_fixture", status: "paid",
      amount_paid: 3900, customer_email: "buyer@example.invalid" } }
  };
  await inbox.receive(invoice);
  assert.ok(!JSON.stringify([...rows]).includes("buyer@example.invalid"));
  await createBillingWebhookInbox(liveOptions).run(inbox.keyFor(invoice.id));
  const jobs = [...rows].filter(([key]) => key.startsWith("tax-job:v1:live:")).map(([, value]) => value);
  assert.deepEqual(jobs.map(job => [job.invoiceId, job.state]), [["in_paid_invoice", "pending"]]);
});
test("processing failures survive restart, back off and stop for review without leaking provider errors",async()=>{
  const f=fixture(async()=>{throw Error("private_provider_payload");});await f.inbox.receive(f.event);
  const restarted=createBillingWebhookInbox(f.options),key=f.inbox.keyFor(f.event.id);
  for(let n=1;n<=20;n++){
    await restarted.run(key);const row=f.rows.get(key);assert.equal(row.attempts,n);
    assert.equal((await restarted.run(key)).processed,false);f.advance(3600001);
  }
  assert.equal(f.rows.get(key).state,"manual_review_required");
  assert.ok(!JSON.stringify([...f.rows]).includes("private_provider_payload"));
});
test("concurrent workers claim once, and an expired worker cannot overwrite recovered queue state",async()=>{
  let release,entered,calls=0;
  const held=new Promise(r=>release=r),started=new Promise(r=>entered=r);
  const f=fixture(async()=>{if(++calls===1){entered();await held;}});
  await f.inbox.receive(f.event);const key=f.inbox.keyFor(f.event.id);
  const slow=f.inbox.run(key);await started;
  try{
    assert.equal((await createBillingWebhookInbox(f.options).run(key)).processed,false);
    f.advance(120001);
    assert.equal((await createBillingWebhookInbox(f.options).run(key)).processed,true);
  }finally{release();}
  assert.equal((await slow).state,"lease_lost");assert.equal(f.rows.get(key).state,"processed");
});
test("queue health exposes only bounded aggregate counts and flags old, unknown and manual-review tasks",async()=>{
  const f=fixture();
  await f.inbox.tick();
  assert.equal((await f.inbox.summary()).needsAttention,false);
  f.rows.set("fixture",{state:"pending",receivedAt:new Date(0).toISOString(),event:{email:"private@example.invalid"}});
  f.advance(1800000);
  assert.ok((await f.inbox.summary()).reasons.includes("pending_over_30_minutes"));
  f.rows.set("unknown",{state:"working",receivedAt:"invalid",leaseUntil:0});
  f.rows.set("manual",{state:"manual_review_required",error:"private_provider_data"});
  const health=await f.inbox.summary();
  assert.equal(health.counts.manual_review_required,1);assert.equal(health.expiredLeases,1);
  assert.ok(health.reasons.includes("unknown_task_age"));
  assert.ok(!JSON.stringify(health).includes("private"));
  for(let n=0;n<101;n++)f.rows.set(`extra${n}`,{state:"pending",receivedAt:new Date(0).toISOString()});
  const bounded=await f.inbox.summary();
  assert.equal(bounded.truncated,true);assert.equal(bounded.countsAreLowerBounds,true);
  assert.ok(bounded.reasons.includes("inventory_truncated"));
  assert.equal(Object.values(bounded.counts).reduce((a,b)=>a+b,0),100);
});
test("worker liveness survives restart, becomes stale, and a failed sweep cannot refresh it",async()=>{
  const f=fixture();
  assert.ok((await f.inbox.summary()).reasons.includes("worker_not_recent"));
  await f.inbox.tick();
  assert.equal((await createBillingWebhookInbox(f.options).summary()).workerAgeMs,0);
  f.advance(1800001);
  assert.ok((await f.inbox.summary()).reasons.includes("worker_not_recent"));
  const prior=(await f.inbox.summary()).lastCompletedAt;
  const bad=createBillingWebhookInbox({...f.options,store:{...f.store,billingWebhookRows:async()=>{throw Error("read_failed");}}});
  await assert.rejects(bad.tick(),/read_failed/);
  assert.equal((await f.inbox.summary()).lastCompletedAt,prior);
  await f.inbox.tick();assert.equal((await f.inbox.summary()).workerAgeMs,0);
});
