"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {materialsFor}=require("../src/materials");
const {materialCost,tonneRow}=require("../public/materials/cost");
const {publicPlans}=require("../src/plans");
const access={paidPlan:"business"};
const now=Date.now();
const row={symbol:"SUGARUSD",price:17.75,timeframe:"1D",receivedAt:new Date(now).toISOString(),pine:{barTime:new Date(now-86400000).toISOString()}};
const sugar=r=>materialsFor(access,{SUGARUSD:r},now).find(x=>x.symbol==="SUGARUSD");
test("only paid Business has seven comparisons separate from watchlists",()=>{
  for(const paidPlan of ["free","plus","pro",undefined])assert.throws(()=>materialsFor({paidPlan,plan:"business"},{}),/business_plan_required/);
  assert.deepEqual(publicPlans().map(p=>p.materialComparisons?.length||0),[0,0,0,7]);
  assert.equal(materialsFor(access,{SUGARUSD:row},now).filter(x=>x.state==="missing").length,6);
});
test("missing, old, invalid and future quotes cannot generate costs",()=>{
  for(const patch of [{price:0},{price:Infinity},{pine:{}},{receivedAt:new Date(now+1000).toISOString()},{receivedAt:new Date(now-37*3600000).toISOString(),pine:{barTime:new Date(now-50*3600000).toISOString()}},{pine:{barTime:new Date(now-73*3600000).toISOString()}}]){
    const r=sugar({...row,...patch});assert.equal(r.price,null);assert.equal(materialCost(r,1),null);
  }
});
test("quote unit conversion, supplier spread and ringgit",()=>{
  const s=sugar(row);
  assert.deepEqual(materialCost(s,100,18),{currency:"USD",reference:17.75,supplier:18,difference:0.25});
  assert.equal(tonneRow(s).price.toFixed(2),"391.32");
  assert.equal(materialCost({...s,currency:"MYR",price:4553},2).reference,9106);
  assert.equal(materialCost(tonneRow({...s,currency:"USD",price:5.45}),10,12300).reference.toFixed(2),"120151.93");
  assert.equal(materialCost(s,-1),null);assert.equal(materialCost(s,1,0),null);
});
