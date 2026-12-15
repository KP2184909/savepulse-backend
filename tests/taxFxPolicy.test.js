"use strict";
const test=require('node:test'),assert=require('node:assert/strict');
const{selectBotTaxRateDate}=require('../src/taxFxPolicy');
const at=s=>Date.parse(s)/1000;
test('reference date is not confused with receipt date, holidays/weekends use published announcement day',()=>{assert.equal(selectBotTaxRateDate(at('2026-10-29T13:00:00+07:00')).rateDate,'2026-10-28');assert.equal(selectBotTaxRateDate(at('2026-04-16T13:00:00+07:00')).rateDate,'2026-04-10');assert.equal(selectBotTaxRateDate(at('2026-10-25T13:00:00+07:00')).rateDate,'2026-10-21');});
test("2026 special national holiday and the 2027 bank calendar select the previous available business close", () => {
  const closure = selectBotTaxRateDate(at("2026-12-16T13:00:00+07:00"));
  assert.equal(closure.rateDate, "2026-12-14");
  assert.match(closure.specialHolidaySource, /20261117/);
  assert.equal(selectBotTaxRateDate(at("2026-12-17T13:00:00+07:00")).rateDate, "2026-12-15");
  const january = selectBotTaxRateDate(at("2027-01-04T13:00:00+07:00"));
  assert.equal(january.rateDate, "2026-12-30");
  assert.match(january.calendarSource, /25690175/);
  assert.match(january.rateCalendarSource, /25680162/);
  assert.equal(selectBotTaxRateDate(at("2027-02-23T13:00:00+07:00")).rateDate, "2027-02-19");
});
test('unreviewed years, special closures, early morning and month-end never silently fall back',()=>{for(const s of ['2028-01-05T13:00:00+07:00','2026-10-19T13:00:00+07:00','2026-10-29T01:00:00+07:00','2026-10-30T13:00:00+07:00'])assert.throws(()=>selectBotTaxRateDate(at(s)),/review_required/);});
