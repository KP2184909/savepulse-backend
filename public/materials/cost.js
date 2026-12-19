"use strict";
function materialCost(row, quantity, quote) {
  const positive = x => Number.isFinite(x) && x > 0;
  if (row.state !== "available" || !positive(row.price) || !positive(quantity) ||
      (quote != null && !positive(quote))) return null;
  const scale = row.currency === "US cents" ? 100 : 1;
  const reference = quantity * row.price / scale;
  const supplier = quote == null ? null : quantity * quote / scale;
  if (![reference, supplier ?? 1].every(x => positive(x) && x < 1e13)) return null;
  return {currency:scale === 100 ? "USD" : row.currency, reference, supplier,
    difference:supplier == null ? null : supplier-reference};
}
if (typeof module !== "undefined") module.exports = {materialCost};

function tonneRow(row) {
  if (row.unit !== "pound" || row.state !== "available") return row;
  return {...row, unit:"metric tonne", currency:"USD",
    price:row.price * 1000 / 0.45359237 / (row.currency === "US cents" ? 100 : 1)};
}
if (typeof module !== "undefined") module.exports.tonneRow = tonneRow;
