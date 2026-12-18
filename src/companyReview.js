"use strict";

// Intake only. Inclusion in this list never authorizes a tax rate or a charge.
const markets = Object.freeze({
  SG: "Singapore", MY: "Malaysia", VN: "Vietnam", ID: "Indonesia", PH: "Philippines",
  AE: "United Arab Emirates", HK: "Hong Kong", AU: "Australia", NZ: "New Zealand",
  GB: "United Kingdom", DE: "Germany", NL: "Netherlands", JP: "Japan", IN: "India",
  US: "United States", CA: "Canada", ZA: "South Africa", TR: "Türkiye", PL: "Poland", TW: "Taiwan"
});
function companyRequest(input) {
  const { country, serviceUseCountry, plan, company, companyConfirmed } = input || {};
  if (companyConfirmed !== true || typeof company !== "string" || company.trim().length < 2 ||
      company.length > 200 || /[\x00-\x1f\x7f]/.test(company) ||
      typeof country !== "string" || !Object.hasOwn(markets, country) ||
      ![...Object.keys(markets), "TH", "MULTIPLE", "OTHER"].includes(serviceUseCountry) ||
      !["plus", "pro", "business"].includes(plan)) {
    throw Object.assign(Error("invalid_company_request"), { status: 422 });
  }
  return { company: company.trim(), country, serviceUseCountry, plan, companyConfirmed,
    checks: [country === serviceUseCountry ? "verify_service_use" : "review_cross_border_use",
      "verify_business", "review_destination_tax", "review_thai_vat_and_evidence", "verify_invoice_format"] };
}
module.exports = { markets, companyRequest };
