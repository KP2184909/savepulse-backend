"use strict";
const $ = id => document.getElementById(id);
let catalog, account, busy = false;
const token = () => localStorage.getItem("savepulse_session") || "";
const billingBase = window.location.hostname === "deploy-preview-10--astounding-fenglisu-0ff097.netlify.app" ? "/sandbox-billing/" : "/api/v1/billing/";
const names = { plus: "Plus", pro: "Pro", business: "Business" };
const errors = {
  company_review_pending: "An international review is pending. No charge was made. Refresh membership to see the request.",
  invalid_company_request: "Check the company name, country, place of use and confirmation.",

  tax_fx_exact_date_unavailable: "The Bank of Thailand has not published the rate for this payment date yet. Try again after publication. Membership access is unaffected.",
  authentication_required: "Verify your email before continuing.", billing_test_mailbox_required: "Sandbox testing is limited to the authorized test mailbox.",
  billing_membership_exists_use_portal: "You already have a membership. Use Manage billing & receipts.", billing_checkout_already_open: "A checkout is already open for another plan. Complete or cancel it before choosing another plan.",
  billing_existing_membership_needs_migration: "Your existing membership is preserved. Contact support to connect billing management.",
  billing_payment_processing: "Stripe is processing this checkout. Refresh membership after it finishes.", billing_busy_retry: "Another membership action is in progress. Please try again shortly.",
  billing_unavailable: "Paid signup is not available yet. The no-card trial is separate and remains available.",
  billing_live_not_ready: "Paid signup is not open yet. You can use the separate no-card trial.",
  billing_live_tax_configuration_required: "Paid signup is temporarily unavailable while billing is being prepared. No payment was started.",
  billing_country_not_supported: "This checkout supports service use in Thailand only. For overseas or mixed use, contact support before paying.",
  billing_details_required: "Enter your full billing name, address and five-digit Thai postal code before checkout.",
  billing_tax_details_invalid: "Check your 13-digit Tax ID and five-digit branch code. Use 00000 for the head office.",
  billing_provider_unavailable: "We could not confirm the latest billing status with Stripe. Refresh membership before trying again.",
  billing_membership_not_found: "No linked paid membership was found. Refresh membership or contact support if you have already paid."
};
async function api(route, body) {
  const response = await fetch(`${billingBase}${route}`, { method: body === undefined ? "GET" : "POST", cache: "no-store", headers: { "content-type": "application/json", ...(token() ? { authorization: `Bearer ${token()}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw Error(errors[data.error] || "The server could not confirm this action. Refresh membership before retrying; this message does not confirm a payment or a change to your existing access.");
  return data;
}
function setupMarkets() {
  if (!$("billingRoute") || !catalog?.companyMarkets || billingBase !== "/api/v1/billing/") return;
  const countries = Object.entries(catalog.companyMarkets).sort((a,b) => a[1].localeCompare(b[1]));
  for (const [code, label] of countries) {
    $("companyCountry").add(new Option(label, code));
    $("useCountry").add(new Option(label, code));
  }
  for (const [code,label] of [["TH","Thailand"],["MULTIPLE","Multiple countries or regions"],["OTHER","Other / unsure"]]) {
    $("useCountry").add(new Option(label, code));
  }
  const route = $("billingRoute");
  if (new URLSearchParams(window.location.search).get("billing") === "international" ||
      sessionStorage.getItem("companyBilling") === "yes") route.value = "company";
  route.onchange = () => {
    sessionStorage.setItem("companyBilling", route.value === "company" ? "yes" : "no");
    $("replaceConfirmed").checked = false;
    draw();
  };
  if (route.value === "company") sessionStorage.setItem("companyBilling", "yes");
}
function draw() {
  const review = account?.companyReview;
  const available = Boolean($("billingRoute")?.onchange && catalog?.enabled && !(account?.managed && !["canceled","incomplete_expired"].includes(account.status)));
  const overseas = available && $("billingRoute").value === "company";
  if ($("routePanel")) {
    $("routePanel").hidden = !available;
    $("billingRoute").disabled = busy;
    $("companyForm").hidden = !overseas;
    $("reviewStatus").hidden = !review;
    if (review) $("reviewStatus").textContent = `Review requested for ${review.company} · ${names[review.plan]} · ${review.reference}. No payment taken. Submitting changes replaces this request.`;
    $("replaceReview").hidden = !review;
    $("replaceConfirmed").required = Boolean(review && !overseas);
  }
  if ($("billingDetails")) $("billingDetails").hidden = overseas || !catalog?.billingDetailsRequired || Boolean(account?.managed && !["canceled", "incomplete_expired"].includes(account.status));
  $("plans").replaceChildren();
  for (const plan of catalog?.plans || []) {
    if (!names[plan.id] || !Number.isFinite(plan.amount) || plan.currency !== "USD" || plan.interval !== "month") continue;
    const card = document.createElement("section"); card.className = "plan";
    const title = document.createElement("h2"); title.textContent = names[plan.id];
    const price = document.createElement("p"); price.className = "price"; price.textContent = `$${plan.amount} USD / month`;
    const note = document.createElement("p"); note.textContent = catalog.mode === "test" ? `Sandbox demonstration. No real charge. Test access only.${catalog.taxLabel ? " " + catalog.taxLabel : ""}` : catalog.enabled ? "Charged at signup. Renews monthly until cancelled." : "Listed price. Online checkout is currently closed.";
    const button = document.createElement("button"); button.textContent = catalog.mode === "test" ? `Test ${names[plan.id]} checkout` : catalog.enabled ? `Subscribe to ${names[plan.id]}` : "Checkout not available";
    if (overseas) {
      note.textContent = "Company review only. No payment today.";
      button.textContent = `Request ${names[plan.id]} review`;
    }
    button.disabled = busy || !account?.email || !catalog.enabled || (account?.managed && !["canceled", "incomplete_expired"].includes(account.status));
    button.onclick = () => action(async () => {
      if (!account?.email) throw Error("Verify your email before continuing.");
      if (overseas) {
        if (!$("companyForm").reportValidity()) throw Error("Complete your company details first.");
        const result = await api("company-review", { company: $("companyName").value, country: $("companyCountry").value,
          serviceUseCountry: $("useCountry").value, companyConfirmed: $("companyConfirmed").checked, plan: plan.id });
        if (!result.companyReview?.reference) throw Error("Refresh membership to check your request.");
        account.companyReview = result.companyReview;
        $("message").textContent = "Company review requested. No subscription or payment was created.";
        draw();
        $("reviewStatus").scrollIntoView({block:"center"});
        return;
      }
      if (catalog.billingDetailsRequired) {
        if (!$("billingDetails")) throw Error("This page was updated. Reload before continuing.");
        if (!$("billingDetails").reportValidity()) throw Error("Complete your billing details before checkout.");
        await api("profile", { name: $("billingName").value, address: $("billingAddress").value, postalCode: $("billingPostal").value, taxId: $("billingTaxId").value, branchCode: $("billingBranch").value, country: "TH", serviceUseCountry: "TH", domesticUseConfirmed: $("domesticUse").checked, replaceCompanyRequest: $("replaceConfirmed")?.checked ? review?.reference : undefined });
      }
      const result = await api("checkout", { email: account.email, plan: plan.id });
      if (!result.checkout?.configured || !result.checkout.url?.startsWith("https://checkout.stripe.com/")) throw Error("Checkout was not confirmed by the server.");
      window.location.assign(result.checkout.url);
    });
    card.append(title, price, note, button);
    if (plan.id === "business") {
      const link = document.createElement("a");
      link.href = "/materials/";
      link.textContent = "Compare supplier quotes for seven raw materials ↗";
      card.append(link);
    }
    $("plans").append(card);
  }
  if (overseas && !account?.email) $("verifyLink").textContent = "Verify email before registering a company";
  else $("verifyLink").textContent = "Verify email to continue";
  $("verifyLink").hidden = Boolean(account?.email);
  $("refresh").hidden = !account?.email;
  $("portal").hidden = !account?.portalAvailable;
  $("portal").disabled = busy;
  if ($("taxDocumentPanel")) $("taxDocumentPanel").hidden = catalog?.mode !== "test" || !account?.managed;
  if ($("taxDocument")) $("taxDocument").disabled = busy;
  if (account) $("status").textContent = `Email: ${account.email}\nCurrent paid access: ${account.plan}\nBilling status: ${account.status}${account.paidUntil ? `\nPaid through: ${new Date(account.paidUntil).toLocaleString()}` : ""}\nRenewal: ${account.renews ? "on" : "off"}${account.cancellationScheduled ? " (cancellation scheduled)" : ""}`;
}
async function action(fn) {
  if (busy) return; busy = true; draw();
  $("message").textContent = "Checking with the server…";
  try { await fn(); } catch (error) { $("message").textContent = error.message; }
  finally { busy = false; draw(); }
}
async function refresh() {
  const identityResponse = await fetch("/api/v1/trial/status", { cache: "no-store", headers: { authorization: `Bearer ${token()}` } });
  const verified = await identityResponse.json();
  if (!identityResponse.ok || !verified.email) throw Error("Verify your email before continuing.");
  const status = await api("status");
  account = { ...status, email: verified.email };
  if (status.companyReview && $("billingRoute")) {
    $("billingRoute").value = "company";
    $("companyName").value = status.companyReview.company;
    $("companyCountry").value = status.companyReview.country;
    $("useCountry").value = status.companyReview.serviceUseCountry;
    $("replaceConfirmed").checked = false;
  }
  $("message").textContent = !catalog.enabled ? "Paid signup is not open. Your existing membership status is shown below; linked members can still manage billing and renewal." : catalog.mode === "test" ? "STRIPE SANDBOX — test only. No real payment or live membership is created." : "Membership status confirmed by the server.";
}
$("refresh").onclick = () => action(refresh);
$("portal").onclick = () => action(async () => { const result = await api("portal", {}); if (!result.url?.startsWith("https://billing.stripe.com/")) throw Error("Billing portal unavailable."); window.location.assign(result.url); });
if ($("taxDocument")) $("taxDocument").onclick = () => action(async () => {
  const result = await api("tax-document", {});
  if (result.pending) {
    $("taxDocumentStatus").textContent = result.state === "review" ? "This payment needs a tax-document review. Membership access is unaffected." : "The document is queued. The server will retry when the required rate is available. Membership access is unaffected.";
    $("message").textContent = "Tax document status confirmed by the server.";
    return;
  }
  if (result.document?.paymentMode !== "test" || !result.document?.invoiceNumber?.startsWith("TEST-") || typeof result.html !== "string") throw Error("Test document was not confirmed.");
  $("taxDocumentPreview").srcdoc = result.html;
  $("taxDocumentPreview").hidden = false;
  $("taxDocumentStatus").textContent = `${result.document.invoiceNumber} — ${result.delivery === "sent" ? "Test email accepted by the provider; inbox delivery is not yet confirmed." : "Document prepared. Test email delivery is not configured."}`;
  $("message").textContent = "Test document confirmed by the server.";
});
action(async () => {
  catalog = await api("catalog");
  setupMarkets();
  if (billingBase === "/api/v1/billing/" && catalog.enabled === false && !catalog.plans?.length) {
    // List published prices while billing stays closed; these never become checkout prices.
    try {
      const response = await fetch("/api/v1/plans", { cache: "no-store" });
      if (response.ok) {
        const { plans } = await response.json();
        catalog.plans = (Array.isArray(plans) ? plans : [])
          .filter(plan => Object.hasOwn(names, plan.id) && Number.isFinite(plan.prices?.usdMonthly) && plan.prices.usdMonthly > 0)
          .map(plan => ({ id: plan.id, amount: plan.prices.usdMonthly, currency: "USD", interval: "month" }));
      }
    } catch (_) { /* Billing remains closed even if the public plan catalog is unavailable. */ }
  }
  if (token()) await refresh();
  else if (!catalog.enabled) $("message").textContent = "Paid signup is not open yet. You can use the separate 14-day no-card trial.";
  else $("message").textContent = "Verify your email, then choose a plan. Your trial will not convert to paid automatically.";
});
