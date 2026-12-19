"use strict";
const { COMMODITY_ASSETS } = require("./signalEngine");
const hour = 3600000;

// Keep procurement comparisons separate from alert, trading and FX logic.
function materialsFor(access, signals, now = Date.now()) {
  if (access?.paidPlan !== "business") {
    throw Object.assign(new Error("business_plan_required"), {status:403});
  }
  return Object.entries(COMMODITY_ASSETS).map(([symbol, meta]) => {
    const row = signals[symbol];
    const received = Date.parse(row?.receivedAt);
    const bar = Date.parse(row?.pine?.barTime);
    const valid = row?.symbol === symbol && row.timeframe === "1D" &&
      Number.isFinite(row.price) && row.price > 0 && received <= now &&
      bar <= received && received - bar <= 7*24*hour;
    const state = !valid ? "missing" : now-received > 36*hour || now-bar > 72*hour ? "stale" : "available";
    return {symbol, th:meta.th, en:meta.en, unit:meta.unit, currency:meta.currency,
      receivedAt: valid ? new Date(received).toISOString() : null,
      barTime: valid ? new Date(bar).toISOString() : null, state,
      price: state === "available" ? row.price : null};
  });
}
module.exports = {materialsFor};
