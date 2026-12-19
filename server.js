"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");

const {
  ACTIONS,
  TRACKED_ASSETS,
  COMMODITY_ASSETS,
  normalizeSymbol,
  applyAutoDemotion,
  createDefaultSignal,
  createSignal,
  userFacingActionForDirection
} = require("./src/signalEngine");
const { recipientsFromEnv, sendSignalEmail, sendWelcomeEmail } = require("./src/emailDispatcher");
const { buildDailyDigestEmail, buildEmailPreviewIndex } = require("./src/dailyDigestEmail");
const { createSupabasePersistence } = require("./src/persistence");
const {
  deliveryDecisionForSignal,
  isAssetAllowedForPlan,
  normalizePlan,
  planFor,
  publicPlans,
  sanitizeChannels,
  sanitizeWatchlist,
  subscriberEntitlements
} = require("./src/plans");

const { createTrialStore, createTrialMailer, createTrialLifecycle } = require("./src/trialLifecycle");
const { createBillingLifecycle, createStripeApi } = require("./src/billingLifecycle");
const { createBillingRiskOperations } = require("./src/billingRiskOperations");
const { inspectLiveBilling, createLivePreflightReader, REQUIRED_EVENTS } = require("./src/billingLivePreflight");
const { buildThaiTaxInvoiceDraft, renderThaiTaxInvoiceDraft } = require("./src/thaiTaxInvoiceDraft");
const { buildVerifiedLiveTaxInvoiceDraft } = require("./src/liveTaxInvoiceDraft");
const { createEtaxRuntime } = require("./src/etaxRuntime");
const { createBotTaxFx } = require("./src/botTaxFx");
const { verifyStripeWebhookSignature } = require("./src/stripeSignature");
const { createBillingWebhookInbox } = require("./src/billingWebhookInbox");
const trialStore = createTrialStore();
const legacyPaidPlan = trialStore.paidPlan.bind(trialStore);
let billing;
trialStore.paidPlan = async email => {
  if (billing?.enabled) {
    const status = await billing.reconcileEmail(email);
    if (status.managed) return status.plan;
  }
  return legacyPaidPlan(email);
};
const trialConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.RESEND_API_KEY && process.env.FROM_EMAIL && process.env.TRIAL_ENABLED !== "false");
let trialDatabaseReady = false;
const trialProbe = (async () => {
  if (!trialConfigured) return;
  try {
    const key = `trial-readiness:${crypto.randomUUID()}`;
    if (!await trialStore.insert(key, { version: 1, probe: true })) return;
    if (!await trialStore.cas(key, 1, { version: 2, probe: true })) return;
    trialDatabaseReady = (await trialStore.get(key))?.version === 2;
  } catch (_) { trialDatabaseReady = false; }
})();
const trials = createTrialLifecycle({ store: trialStore, send: createTrialMailer(), enabled: trialConfigured });
billing = createBillingLifecycle({ store: trialStore, stripe: createStripeApi(), identity: token => trials.identity(token) });
const billingRisks = createBillingRiskOperations({ store: trialStore, stripe: createStripeApi(),
  invoiceSource: invoiceId => billing.paidInvoiceForTaxDraft(invoiceId, true) });
const etax = createEtaxRuntime({ store: trialStore, mode: billing.mode === "live" ? "live" : null, source: async invoiceId => {
  if (process.env.BILLING_DOMESTIC_VAT_ENABLED !== "true") {
    throw Object.assign(new Error("billing_invoice_tax_review_required"), { status: 422 });
  }
  const context = await billing.paidInvoiceForTaxDraft(invoiceId, true);
  const { payment } = context;
  const payments = await createStripeApi()("GET", "/invoice_payments", { invoice: invoiceId, status: "paid", limit: 2 });
  const received = payments?.data?.[0];
  if (payments?.has_more !== false || payments.data?.length !== 1 || received?.invoice !== invoiceId ||
      received.livemode !== true || received.status !== "paid" || received.currency !== payment.currency ||
      received.amount_paid !== payment.amount_paid || received.payment?.type !== "payment_intent" ||
      !/^pi_\w+$/.test(received.payment.payment_intent || "")) {
    throw Object.assign(new Error("billing_invoice_tax_review_required"), { status: 422 });
  }
  const draft = await buildVerifiedLiveTaxInvoiceDraft({
    invoiceId, paidInvoice: async () => context,
    getBotRate: createBotTaxFx({ token: process.env.BOT_EXCHANGE_RATE_API_KEY, store: trialStore }),
  });
  return { mode: "live", evidenceVerified: true, draft, fxEvidence: draft.fx, recipient: context.recipient };
} });
const billingWebhookInbox = billing.enabled && process.env.BILLING_WEBHOOK_QUEUE_ENABLED === "true"
  ? createBillingWebhookInbox({ store: trialStore, mode: billing.mode, accountId: process.env.STRIPE_EXPECTED_ACCOUNT_ID,
    processEvent: async event => {
      const result = await billing.event(event);
      await etax.enqueue?.(event, result);
      if (result.email) await syncBillingSubscriber(result.email);
    } }) : null;
async function liveTaxCheckoutReady() {
  return Boolean(billingWebhookInbox && process.env.BOT_EXCHANGE_RATE_API_KEY && await etax.ready());
}
async function requireTrialReady() {
  await trialProbe;
  if (!trialDatabaseReady) throw Object.assign(new Error("trial_not_available"), { status: 503 });
}
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || "state");
const PUBLIC_DIR = path.join(__dirname, "public");
const SIGNALS_FILE = path.join(DATA_DIR, "signals.json");
const SUBSCRIBERS_FILE = path.join(DATA_DIR, "subscribers.json");
const NOTIFICATIONS_FILE = path.join(DATA_DIR, "notifications.json");
const INVOICES_FILE = path.join(DATA_DIR, "invoices.json");
const DAILY_FREE_QUOTA = Number(process.env.DAILY_FREE_QUOTA || 50);
const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "SAVEPULSE_MASTER_KEY_2026");
const ADMIN_READINESS_KEY = process.env.ADMIN_READINESS_KEY || process.env.ADMIN_API_KEY || "";
const STRIPE_REQUIRED_WEBHOOK_EVENTS = REQUIRED_EVENTS;
const RECENT_STRIPE_EVENT_LIMIT = 25;

fs.mkdirSync(DATA_DIR, { recursive: true });

let signalsBySymbol = loadJson(SIGNALS_FILE, {});
let subscribers = loadJson(SUBSCRIBERS_FILE, []);
let notificationQueue = loadJson(NOTIFICATIONS_FILE, []);
let invoices = loadJson(INVOICES_FILE, []);
const recentStripeEvents = [];
const persistence = createSupabasePersistence();

function loadJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    return fallback;
  }
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization,x-savepulse-secret,x-savepulse-admin-key,x-admin-key",
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function sendEmpty(res, statusCode) {
  res.writeHead(statusCode, {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization,x-savepulse-secret,x-savepulse-admin-key,x-admin-key"
  });
  res.end();
}

function sendText(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "access-control-allow-origin": "*",
    "content-type": contentType
  });
  res.end(body);
}

function runBackgroundTask(label, task) {
  Promise.resolve()
    .then(task)
    .catch((error) => {
      console.warn(`${label} failed: ${error.message}`);
    });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bodyLength = 0;

    req.on("data", (chunk) => {
      chunks.push(chunk);
      bodyLength += chunk.length;

      if (bodyLength > 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

async function parseBody(req) {
  const bodyBuffer = await readRawBody(req);
  const body = bodyBuffer.toString("utf8");

  if (!body) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Error("invalid JSON body");
  }
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : "";
}

function incomingSecret(req, body) {
  return body.secret_key || body.secretKey || req.headers["x-savepulse-secret"] || bearerToken(req);
}

function incomingAdminSecret(req) {
  return (
    req.headers["x-savepulse-admin-key"] ||
    req.headers["x-admin-key"] ||
    req.headers["x-savepulse-secret"] ||
    bearerToken(req)
  );
}

function publicSignal(signal) {
  const effective = applyAutoDemotion(signal);
  return {
    ...effective,
    ...(COMMODITY_ASSETS[effective.symbol] ? {
      asset: { ...COMMODITY_ASSETS[effective.symbol], kind: "commodity", continuousFuture: true },
      // EMA direction alone cannot establish a cheap purchasing window.
      meta: {
        tone: "neutral",
        th: { label: "ข้อมูลอ้างอิงวัตถุดิบ", headline: "ตรวจสอบบริบทก่อนตัดสินใจจัดซื้อ", guidance: "สถานะจาก EMA ไม่ใช่หลักฐานว่าราคาถูกหรือจะประหยัดต้นทุน" },
        en: { label: "Commodity reference", headline: "Review context before purchasing", guidance: "EMA states do not establish cheap prices or proven cost savings." }
      }
    } : {}),
    legalBoundary:
      "Decision intelligence only. Not financial advice, trading instruction, or return guarantee."
  };
}

function userFacingSignal(signal, userFromCurrency, userToCurrency) {
  if (COMMODITY_ASSETS[signal.symbol]) return {
    supported: true, kind: "commodity_reference", inverted: false,
    label: { en: "Commodity reference benchmark", th: "ข้อมูลราคาอ้างอิงวัตถุดิบ" },
    copy: { en: "Continuous futures reference only. EMA direction does not establish cheap prices or cost savings. This is not a currency conversion or a supplier quote.", th: "ราคาอ้างอิงสัญญาซื้อขายล่วงหน้าต่อเนื่องเท่านั้น EMA ไม่ยืนยันว่าราคาถูกหรือประหยัดต้นทุน ไม่ใช่การแปลงสกุลเงินหรือราคาจากผู้ขาย" }
  };
  const resolved = userFacingActionForDirection({
    symbol: signal.symbol,
    action: signal.action,
    userFromCurrency,
    userToCurrency
  });

  return {
    supported: resolved.supported,
    direction: resolved.direction,
    inverted: resolved.inverted,
    base: resolved.base,
    quote: resolved.quote,
    label: resolved.label,
    copy: resolved.copy
  };
}

function quotaSnapshot() {
  const freeSubscribers = subscribers.filter((subscriber) => normalizePlan(subscriber.plan) === "free").length;
  const used = Math.min(DAILY_FREE_QUOTA, freeSubscribers);
  return {
    limit: DAILY_FREE_QUOTA,
    used,
    remaining: Math.max(0, DAILY_FREE_QUOTA - used)
  };
}

function listAssets() {
  const signals = {
    ...Object.fromEntries(TRACKED_ASSETS.map((symbol) => [symbol, createDefaultSignal(symbol)])),
    ...signalsBySymbol
  };

  const order = new Map(TRACKED_ASSETS.map((symbol, index) => [symbol, index]));

  return Object.values(signals)
    .map(publicSignal)
    .sort((a, b) => {
      const aOrder = order.has(a.symbol) ? order.get(a.symbol) : Number.MAX_SAFE_INTEGER;
      const bOrder = order.has(b.symbol) ? order.get(b.symbol) : Number.MAX_SAFE_INTEGER;
      return aOrder - bOrder || a.symbol.localeCompare(b.symbol);
    });
}

function listStoredSignals() {
  const order = new Map(TRACKED_ASSETS.map((symbol, index) => [symbol, index]));

  return Object.values(signalsBySymbol)
    .filter((signal) => TRACKED_ASSETS.includes(String(signal?.symbol || "").trim().toUpperCase()))
    .map(publicSignal)
    .sort((a, b) => {
      const aOrder = order.has(a.symbol) ? order.get(a.symbol) : Number.MAX_SAFE_INTEGER;
      const bOrder = order.has(b.symbol) ? order.get(b.symbol) : Number.MAX_SAFE_INTEGER;
      return aOrder - bOrder || a.symbol.localeCompare(b.symbol);
    });
}

function latestSignalSummary(signal) {
  const effective = publicSignal(signal);
  const pine = effective.pine || {};

  return {
    symbol: effective.symbol,
    ...(effective.asset ? { asset: effective.asset } : {}),
    action: effective.action,
    rawAction: effective.rawAction || effective.action,
    label: {
      th: effective.meta?.th?.label || null,
      en: effective.meta?.en?.label || null
    },
    timeframe: effective.timeframe || "1D",
    price: effective.price ?? null,
    source: effective.source || null,
    receivedAt: effective.receivedAt || null,
    ageHours: effective.ageHours ?? null,
    expired: Boolean(effective.expired),
    decisionWindowExpired: Boolean(effective.decisionWindowExpired),
    demotedFrom: effective.demotedFrom || null,
    businessDaysElapsed: effective.businessDaysElapsed ?? null,
    buyWindowBusinessDays: effective.buyWindowBusinessDays ?? null,
    percentile: effective.percentile
      ? {
          percent: effective.percentile.percent ?? null
        }
      : null,
    pine: {
      detail: pine.detail || null,
      daysInWindow: pine.daysInWindow ?? null,
      emaFast: pine.emaFast ?? null,
      emaSlow: pine.emaSlow ?? null,
      barTime: pine.barTime || null
    }
  };
}

function latestSignalsSnapshot() {
  const signals = listAssets().map(latestSignalSummary);

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    count: signals.length,
    signals,
    safety: {
      secretsExposed: false,
      rawPayloadExposed: false,
      customerIdsExposed: false,
      subscriptionIdsExposed: false,
      supabaseKeysExposed: false
    }
  };
}

function emailIsValid(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

function hasMasterSecret(req, body = {}) {
  return Boolean(WEBHOOK_SECRET && incomingSecret(req, body) === WEBHOOK_SECRET);
}

function hasAdminSecret(req) {
  const incoming = incomingAdminSecret(req);

  if (ADMIN_READINESS_KEY) {
    return incoming === ADMIN_READINESS_KEY;
  }

  return Boolean(WEBHOOK_SECRET && incoming === WEBHOOK_SECRET);
}

function checkoutUrlForPlan(plan, env = process.env) {
  const planId = normalizePlan(plan);
  if (planId === "free") {
    return null;
  }

  return env[`CHECKOUT_${planId.toUpperCase()}_URL`] || null;
}

function publicCheckoutEnabled(env = process.env) {
  const value = env.PUBLIC_CHECKOUT_ENABLED ?? env.CHECKOUT_ENABLED;
  return String(value || "").trim().toLowerCase() === "true";
}

function stripeSecretKey(env = process.env) {
  return env.STRIPE_SECRET_KEY || env.STRIPE_API_KEY || "";
}

function stripeWebhookSecret(env = process.env) {
  return env.STRIPE_WEBHOOK_SECRET || env.STRIPE_SIGNING_SECRET || "";
}

function appBaseUrl(env = process.env) {
  return String(env.APP_BASE_URL || env.PUBLIC_URL || `http://${HOST}:${PORT}`).replace(/\/+$/, "");
}

function checkoutPriceIdForPlan(plan, env = process.env) {
  const planId = normalizePlan(plan);
  if (planId === "free") {
    return "";
  }

  const key = planId.toUpperCase();
  return (
    env[`STRIPE_PRICE_${key}`] ||
    env[`STRIPE_PRICE_${key}_MONTHLY`] ||
    env[`STRIPE_${key}_PRICE_ID`] ||
    ""
  );
}

function checkoutRequirements(plan, env = process.env) {
  const planId = normalizePlan(plan);
  const missing = [];

  if (!stripeSecretKey(env)) {
    missing.push("STRIPE_SECRET_KEY");
  }

  if (!checkoutPriceIdForPlan(planId, env)) {
    missing.push(`STRIPE_PRICE_${planId.toUpperCase()}`);
  }

  return missing;
}

function stripeKeyMode(key) {
  const value = String(key || "");
  if (/^(sk|rk)_live_/.test(value)) {
    return "live";
  }

  if (/^(sk|rk)_test_/.test(value)) {
    return "test";
  }

  return value ? "unknown" : "missing";
}

function supabaseEnvConfigured(env = process.env) {
  return Boolean(
    (env.SUPABASE_URL || env.SUPABASE_PROJECT_URL) &&
      (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY)
  );
}

function billingReadinessSnapshot(env = process.env) {
  const baseUrl = appBaseUrl(env);
  return {
    ok: true,
    scope: "configuration_presence_only",
    launchReady: false,
    requiredNextCheck: "/api/v1/admin/billing/live-preflight",
    generatedAt: new Date().toISOString(),
    endpoints: {
      stripeWebhook: `${baseUrl}/api/v1/billing/webhook`,
      checkout: `${baseUrl}/api/v1/billing/checkout`
    },
    stripe: {
      publicCheckoutEnabled: publicCheckoutEnabled(env),
      lifecycleEnabled: env.BILLING_V2_ENABLED === "true",
      liveApproved: env.BILLING_LIVE_APPROVED === "true",
      taxPolicyConfirmed: env.BILLING_TAX_POLICY_CONFIRMED === "true",
      domesticVatEnabled: env.BILLING_DOMESTIC_VAT_ENABLED === "true",
      expectedAccountConfigured: /^acct_\w+$/.test(env.STRIPE_EXPECTED_ACCOUNT_ID || ""),
      manualTaxRateConfigured: /^txr_\w+$/.test(env.STRIPE_MANUAL_TAX_RATE || ""),
      mode: stripeKeyMode(stripeSecretKey(env)),
      secretKeyConfigured: Boolean(stripeSecretKey(env)),
      webhookSecretConfigured: Boolean(stripeWebhookSecret(env)),
      priceIdsConfigured: {
        plus: Boolean(checkoutPriceIdForPlan("plus", env)),
        pro: Boolean(checkoutPriceIdForPlan("pro", env)),
        business: Boolean(checkoutPriceIdForPlan("business", env))
      },
      requiredWebhookEvents: [...STRIPE_REQUIRED_WEBHOOK_EVENTS]
    },
    supabase: {
      configured: supabaseEnvConfigured(env),
      persistenceEnabled: env === process.env ? persistence.enabled : supabaseEnvConfigured(env)
    },
    adminProtection: {
      adminReadinessKeyConfigured: Boolean(env.ADMIN_READINESS_KEY || env.ADMIN_API_KEY),
      protected: Boolean(env.ADMIN_READINESS_KEY || env.ADMIN_API_KEY || env.WEBHOOK_SECRET || WEBHOOK_SECRET)
    },
    safety: {
      secretsExposed: false,
      rawStripePayloadExposed: false
    }
  };
}

function sanitizeStripeEventResult(result = {}) {
  const payload = {
    updated: Boolean(result.updated),
    reason: result.reason || null
  };

  if (result.subscriber) {
    payload.subscriber = {
      email: result.subscriber.email || null,
      plan: normalizePlan(result.subscriber.plan),
      billing: result.subscriber.billing
        ? {
            provider: result.subscriber.billing.provider || null,
            status: result.subscriber.billing.status || null,
            plan: normalizePlan(result.subscriber.billing.plan || result.subscriber.plan),
            updatedAt: result.subscriber.billing.updatedAt || null
          }
        : null
    };
  }

  return payload;
}

function safeStripeEventSummary(event = {}, result = {}, processedAt = new Date().toISOString()) {
  const object = event?.data?.object || {};
  return {
    id: event.id || null,
    type: event.type || null,
    processedAt,
    object: {
      mode: object.mode || null,
      status: object.status || null,
      paymentStatus: object.payment_status || null,
      hasEmail: Boolean(stripeObjectEmail(object)),
      hasCustomer: Boolean(object.customer),
      hasSubscription: Boolean(object.subscription || String(event.type || "").startsWith("customer.subscription."))
    },
    result: sanitizeStripeEventResult(result)
  };
}

function rememberStripeEvent(event, result) {
  const summary = safeStripeEventSummary(event, result);
  recentStripeEvents.unshift(summary);
  recentStripeEvents.splice(RECENT_STRIPE_EVENT_LIMIT);
  return summary;
}

function persistStripeEvent(event, result) {
  if (!persistence.enabled || typeof persistence.recordStripeEvent !== "function") {
    return;
  }

  persistence.recordStripeEvent(event, sanitizeStripeEventResult(result)).catch((error) => {
    console.warn(`Supabase Stripe event sync failed: ${error.message}`);
  });
}

function safeStripeEventRow(row = {}) {
  return {
    id: row.id || null,
    type: row.type || null,
    processedAt: row.processed_at || null,
    result: sanitizeStripeEventResult(row.result || {})
  };
}

function boundedLimit(value, fallback = 10) {
  return Math.min(RECENT_STRIPE_EVENT_LIMIT, Math.max(1, Math.floor(Number(value) || fallback)));
}

async function stripeEventsSnapshot(limit = 10) {
  const count = boundedLimit(limit);
  let remoteEvents = [];
  let remoteError = null;

  if (persistence.enabled && typeof persistence.listStripeEvents === "function") {
    try {
      remoteEvents = (await persistence.listStripeEvents(count)).map(safeStripeEventRow);
    } catch (error) {
      remoteError = "supabase_stripe_events_read_failed";
    }
  }

  const seen = new Set();
  const merged = [...remoteEvents, ...recentStripeEvents]
    .filter((event) => {
      const key = `${event.id || ""}:${event.type || ""}:${event.processedAt || ""}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, count);

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    source: remoteEvents.length ? "supabase" : "local_memory",
    persistence: {
      enabled: persistence.enabled,
      table: persistence.tables?.stripeEvents || "stripe_events",
      remoteError
    },
    events: merged,
    localBuffered: recentStripeEvents.length
  };
}

async function createStripeCheckoutSession({ email, plan, locale = "en", watchlist = [] }, env = process.env) {
  const planId = normalizePlan(plan);
  const secretKey = stripeSecretKey(env);
  const priceId = checkoutPriceIdForPlan(planId, env);

  if (!secretKey || !priceId || planId === "free") {
    return null;
  }

  const baseUrl = appBaseUrl(env);
  const metadata = {
    email,
    plan: planId,
    locale: locale === "th" ? "th" : "en",
    watchlist: Array.isArray(watchlist) ? watchlist.join(",") : ""
  };
  const form = new URLSearchParams();

  form.append("mode", "subscription");
  form.append("customer_email", email);
  form.append("client_reference_id", email);
  form.append("line_items[0][price]", priceId);
  form.append("line_items[0][quantity]", "1");
  form.append("success_url", `${baseUrl}/?checkout=success&plan=${planId}&session_id={CHECKOUT_SESSION_ID}`);
  form.append("cancel_url", `${baseUrl}/?checkout=cancelled&plan=${planId}`);
  form.append("allow_promotion_codes", "true");

  for (const [key, value] of Object.entries(metadata)) {
    form.append(`metadata[${key}]`, value);
    form.append(`subscription_data[metadata][${key}]`, value);
  }

  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: form
  });
  const payload = await response.json();

  if (!response.ok) {
    throw new Error(payload.error?.message || "Stripe checkout session creation failed");
  }

  return {
    id: payload.id,
    url: payload.url
  };
}

async function checkoutPayload(plan, options = {}, env = process.env) {
  const planId = normalizePlan(plan);

  if (!publicCheckoutEnabled(env)) {
    return {
      plan: planId,
      configured: false,
      provider: "disabled",
      url: null,
      reason: "public_checkout_disabled",
      message: "Paid checkout is not open during Private Beta."
    };
  }

  if (options.email && checkoutRequirements(planId, env).length === 0) {
    try {
      const session = await createStripeCheckoutSession({ ...options, plan: planId }, env);

      if (session?.url) {
        return {
          plan: planId,
          configured: true,
          provider: "stripe",
          url: session.url,
          sessionId: session.id,
          message: "Open this Stripe Checkout session to activate the requested plan."
        };
      }
    } catch (error) {
      return {
        plan: planId,
        configured: false,
        provider: "stripe",
        url: null,
        message: error.message
      };
    }
  }

  return {
    plan: planId,
    configured: false,
    provider: "stripe",
    url: null,
    missing: checkoutRequirements(planId, env),
    message: "Stripe Checkout is not configured yet. Add the Stripe secret key and plan price IDs in Render."
  };
}

function publicSubscriber(record) {
  const payload = {
    id: record.id,
    email: record.email,
    locale: record.locale,
    interest: record.interest,
    plan: normalizePlan(record.plan),
    watchlist: Array.isArray(record.watchlist) ? record.watchlist : [],
    channels: Array.isArray(record.channels) ? record.channels : ["email"],
    preferences: record.preferences || {},
    entitlements: subscriberEntitlements(record),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };

  if (record.billing) {
    payload.billing = {
      provider: record.billing.provider,
      status: record.billing.status,
      plan: normalizePlan(record.billing.plan || record.plan),
      updatedAt: record.billing.updatedAt
    };
  }

  return payload;
}

function buildSubscriberRecord(email, body, existing, plan) {
  const watchlistInput = body.watchlist ?? body.symbols ?? body.symbol ?? existing?.watchlist ?? [];
  const watchlistResult = sanitizeWatchlist(watchlistInput, plan);
  const channels = sanitizeChannels(body.channels ?? existing?.channels ?? ["email"], plan);
  const planConfig = planFor(plan);

  return {
    record: {
      ...existing,
      id: existing?.id || crypto.randomUUID(),
      email,
      locale: body.locale === "th" ? "th" : body.locale === "en" ? "en" : existing?.locale || "en",
      interest: String(body.interest || existing?.interest || "general").slice(0, 40),
      plan,
      watchlist: watchlistResult.watchlist,
      channels,
      preferences: {
        dailyDigest: body.dailyDigest ?? existing?.preferences?.dailyDigest ?? true,
        majorAlertsOnly: planConfig.majorAlertsOnly,
        realTimeAlerts: planConfig.realTimeAlerts
      },
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    watchlistResult
  };
}

function saveSubscriberRecord(record) {
  const existing = subscribers.find((subscriber) => subscriber.email === record.email);

  if (existing) {
    subscribers = subscribers.map((subscriber) => (subscriber.email === record.email ? record : subscriber));
  } else {
    subscribers.push(record);
  }

  saveJson(SUBSCRIBERS_FILE, subscribers);
}

function updateSubscriberPlanFromBilling(email, plan, billing = {}) {
  const normalizedEmail = String(email || "").trim().toLowerCase();

  if (!emailIsValid(normalizedEmail)) {
    return { updated: false, reason: "valid_email_required" };
  }

  const existing = subscribers.find((subscriber) => subscriber.email === normalizedEmail);
  const planId = normalizePlan(plan);
  const { record, watchlistResult } = buildSubscriberRecord(normalizedEmail, {}, existing, planId);

  record.billing = {
    ...(existing?.billing || {}),
    provider: "stripe",
    ...billing,
    plan: planId,
    updatedAt: new Date().toISOString()
  };

  saveSubscriberRecord(record);

  return {
    updated: true,
    subscriber: publicSubscriber(record),
    rejectedWatchlist: watchlistResult.rejected
  };
}

function notificationCandidates() {
  const envSubscribers = recipientsFromEnv().map((email) => ({
    id: `env-${email}`,
    email,
    locale: email.endsWith(".th") ? "th" : "en",
    plan: "pro",
    watchlist: [],
    channels: ["email"],
    source: "env"
  }));

  const seen = new Set();
  return [...subscribers, ...envSubscribers].filter((subscriber) => {
    const email = String(subscriber.email || "").trim().toLowerCase();

    if (!email || seen.has(email)) {
      return false;
    }

    seen.add(email);
    return true;
  });
}

function subscribersForSignal(signal) {
  const eligible = [];
  const skipped = {};

  for (const subscriber of notificationCandidates()) {
    const delivery = deliveryDecisionForSignal(subscriber, signal);

    if (delivery.eligible) {
      eligible.push({
        ...subscriber,
        plan: delivery.plan,
        channels: delivery.channels,
        delivery
      });
      continue;
    }

    skipped[delivery.reason] = (skipped[delivery.reason] || 0) + 1;
  }

  return { eligible, skipped };
}

function notifiableAction(action) {
  return action === ACTIONS.STRONG_BUY || action === ACTIONS.SELL_ZONE;
}

function enqueueSignalNotifications(signal, effectiveSignal) {
  if (!notifiableAction(signal.action)) {
    return { queued: 0, skipped: true, reason: "action_not_notifiable" };
  }

  const { eligible, skipped } = subscribersForSignal(signal);
  const now = new Date();
  const jobs = eligible.map((subscriber) => {
    const scheduledAt = new Date(now.getTime() + subscriber.delivery.delayMinutes * 60 * 1000);

    return {
      id: crypto.randomUUID(),
      status: "pending",
      type: "signal_alert",
      createdAt: now.toISOString(),
      scheduledFor: scheduledAt.toISOString(),
      subscriber: publicSubscriber(subscriber),
      delivery: {
        plan: subscriber.delivery.plan,
        channels: subscriber.delivery.channels,
        delayMinutes: subscriber.delivery.delayMinutes
      },
      signal,
      effectiveSignal
    };
  });

  notificationQueue.push(...jobs);
  saveJson(NOTIFICATIONS_FILE, notificationQueue);

  return {
    queued: jobs.length,
    immediate: jobs.filter((job) => job.delivery.delayMinutes === 0).length,
    delayed: jobs.filter((job) => job.delivery.delayMinutes > 0).length,
    skippedByReason: skipped,
    nextScheduledFor: jobs
      .map((job) => job.scheduledFor)
      .sort()
      .at(0)
  };
}

async function flushNotificationQueue(now = new Date()) {
  const dueJobs = notificationQueue.filter((job) => {
    return job.status === "pending" && new Date(job.scheduledFor).getTime() <= now.getTime();
  });

  if (dueJobs.length === 0) {
    return { due: 0, sent: 0, failed: 0, skipped: 0 };
  }

  for (const job of dueJobs) {
    try {
      const subscriber = await resolveBillingSubscriber(job.subscriber);
      const delivery = deliveryDecisionForSignal(subscriber, job.signal);
      if (!delivery.eligible) {
        job.status = "skipped";
        job.finishedAt = new Date().toISOString();
        job.result = { skipped: true, reason: "current_membership_not_eligible" };
        continue;
      }
      const result = await sendSignalEmail({
        signal: job.signal,
        effectiveSignal: job.effectiveSignal,
        subscriber
      });

      job.result = result;
      job.finishedAt = new Date().toISOString();
      job.status = result.ok ? "sent" : result.skipped ? "skipped" : "failed";
    } catch (error) {
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.result = { ok: false, error: error.message };
    }
  }

  saveJson(NOTIFICATIONS_FILE, notificationQueue);

  return {
    due: dueJobs.length,
    sent: dueJobs.filter((job) => job.status === "sent").length,
    failed: dueJobs.filter((job) => job.status === "failed").length,
    skipped: dueJobs.filter((job) => job.status === "skipped").length
  };
}

async function dispatchSignalNotifications(signal, effectiveSignal) {
  const queued = enqueueSignalNotifications(signal, effectiveSignal);

  if (queued.skipped === true) {
    return queued;
  }

  const flushed = await flushNotificationQueue();

  return {
    ...queued,
    flushed
  };
}

function publicNotificationSummary() {
  const counts = notificationQueue.reduce(
    (acc, job) => {
      acc[job.status] = (acc[job.status] || 0) + 1;
      return acc;
    },
    { pending: 0, sent: 0, failed: 0, skipped: 0 }
  );

  const nextPending = notificationQueue
    .filter((job) => job.status === "pending")
    .map((job) => job.scheduledFor)
    .sort()
    .at(0);

  return {
    counts,
    nextPending: nextPending || null
  };
}

function parseDateOnly(value) {
  const raw = String(value || "").trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00+07:00`) : new Date(raw);
  return Number.isFinite(date.getTime()) ? date : null;
}

function invoiceSymbol(currency, targetCurrency) {
  const base = String(currency || "").trim().toUpperCase();
  const target = String(targetCurrency || "THB").trim().toUpperCase();
  const direct = `${base}${target}`;
  const reverse = `${target}${base}`;

  if (TRACKED_ASSETS.includes(direct)) {
    return direct;
  }

  if (TRACKED_ASSETS.includes(reverse)) {
    return reverse;
  }

  return null;
}

function invoiceExposure(invoice) {
  const signal = signalsBySymbol[invoice.symbol] || createDefaultSignal(invoice.symbol);
  const dueDate = new Date(invoice.dueDate);
  const daysUntilDue = Math.ceil((dueDate.getTime() - Date.now()) / (24 * 60 * 60 * 1000));

  return {
    symbol: invoice.symbol,
    daysUntilDue,
    signal: publicSignal(signal)
  };
}

function planFromStripePriceId(priceId, env = process.env) {
  const normalizedPrice = String(priceId || "").trim();

  if (!normalizedPrice) {
    return "free";
  }

  for (const plan of ["plus", "pro", "business"]) {
    if (checkoutPriceIdForPlan(plan, env) === normalizedPrice) {
      return plan;
    }
  }

  return "free";
}

function stripeObjectEmail(object) {
  return String(
    object?.metadata?.email ||
      object?.customer_details?.email ||
      object?.customer_email ||
      object?.client_reference_id ||
      ""
  )
    .trim()
    .toLowerCase();
}

function stripeSubscriptionPriceId(subscription) {
  return subscription?.items?.data?.[0]?.price?.id || "";
}

function applyStripeCheckoutCompleted(session, env = process.env) {
  if (session?.payment_status !== "paid") {
    return { updated: false, reason: "payment_not_confirmed" };
  }
  const email = stripeObjectEmail(session);
  const metadataPlan = normalizePlan(session?.metadata?.plan);
  const plan = metadataPlan === "free" ? normalizePlan(session?.metadata?.requested_plan) : metadataPlan;

  if (plan === "free") {
    return { updated: false, reason: "paid_plan_missing" };
  }

  return updateSubscriberPlanFromBilling(email, plan, {
    customerId: session.customer || null,
    subscriptionId: session.subscription || null,
    status: session.payment_status || session.status || "checkout_completed",
    checkoutSessionId: session.id || null,
    eventSource: "checkout.session.completed",
    envMode: stripeSecretKey(env).startsWith("sk_live_") ? "live" : "test"
  });
}

function applyStripeSubscriptionChanged(subscription, env = process.env) {
  const email = stripeObjectEmail(subscription);
  const plan = normalizePlan(subscription?.metadata?.plan || planFromStripePriceId(stripeSubscriptionPriceId(subscription), env));
  const active = ["active", "trialing"].includes(String(subscription?.status || "").toLowerCase());

  if (!email) {
    return { updated: false, reason: "subscriber_email_missing" };
  }

  if (plan === "free" && active) {
    return { updated: false, reason: "paid_plan_missing" };
  }

  return updateSubscriberPlanFromBilling(email, active ? plan : "free", {
    customerId: subscription.customer || null,
    subscriptionId: subscription.id || null,
    status: subscription.status || "unknown",
    currentPeriodEnd: subscription.current_period_end || null,
    eventSource: "customer.subscription.changed",
    envMode: stripeSecretKey(env).startsWith("sk_live_") ? "live" : "test"
  });
}

function applyStripeEvent(event, env = process.env) {
  const mode = stripeKeyMode(stripeSecretKey(env));
  if (typeof event?.livemode === "boolean" && ((mode === "live" && !event.livemode) || (mode === "test" && event.livemode))) {
    return { updated: false, reason: "stripe_mode_mismatch" };
  }
  const object = event?.data?.object || {};

  switch (event?.type) {
    case "checkout.session.completed":
      return applyStripeCheckoutCompleted(object, env);
    case "customer.subscription.created":
    case "customer.subscription.updated":
      return applyStripeSubscriptionChanged(object, env);
    case "customer.subscription.deleted":
      return applyStripeSubscriptionChanged({ ...object, status: "canceled" }, env);
    case "invoice.payment_succeeded":
    case "invoice.payment_failed":
      return { updated: false, reason: "invoice_event_recorded_only" };
    default:
      return { updated: false, reason: "event_ignored" };
  }
}

function contentTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml"
    }[extension] || "application/octet-stream"
  );
}

function serveStatic(req, res, pathname) {
  const safePath = ["/terms", "/refund"].includes(pathname) ? `${pathname}.html` : pathname === "/trial" ? "/trial/index.html" : pathname.endsWith("/") ? `${pathname}index.html` : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden");
    return;
  }

  fs.readFile(filePath, (error, file) => {
    if (error) {
      sendText(res, 404, "Not found");
      return;
    }

    sendText(res, 200, file, contentTypeFor(filePath));
  });
}

function handleEmailPreview(url, res) {
  const parts = url.pathname.split("/").filter(Boolean);
  const requestedPlan = parts[1];
  const locale = url.searchParams.get("lang") === "en" ? "en" : "th";

  if (!requestedPlan) {
    sendText(res, 200, buildEmailPreviewIndex(locale), "text/html; charset=utf-8");
    return;
  }

  const planId = normalizePlan(requestedPlan);
  if (planId !== requestedPlan.toLowerCase()) {
    sendText(res, 404, "Email preview plan not found");
    return;
  }

  const template = buildDailyDigestEmail({
    plan: planId,
    locale,
    signals: listAssets(),
    dashboardUrl: appBaseUrl()
  });

  sendText(res, 200, template.html, "text/html; charset=utf-8");
}

async function handleWebhook(req, res) {
  const body = await parseBody(req);

  if (!WEBHOOK_SECRET || incomingSecret(req, body) !== WEBHOOK_SECRET) {
    sendJson(res, 401, { error: "unauthorized_webhook" });
    return;
  }

  const signal = createSignal(body);
  const previous = signalsBySymbol[signal.symbol];
  if (COMMODITY_ASSETS[signal.symbol] && previous?.pine?.barTime) {
    const incomingTime = new Date(signal.pine.barTime).getTime();
    const previousTime = new Date(previous.pine.barTime).getTime();
    if (incomingTime <= previousTime) {
      sendJson(res, 200, { accepted: false, reason: incomingTime === previousTime ? "duplicate_bar" : "out_of_order_bar", symbol: signal.symbol });
      return;
    }
  }
  signalsBySymbol[signal.symbol] = signal;
  saveJson(SIGNALS_FILE, signalsBySymbol);

  const effectiveSignal = publicSignal(signal);
  sendJson(res, 202, {
    accepted: true,
    signal: effectiveSignal,
    notificationDispatch: { status: "scheduled_background" },
    emailDispatch: { status: "scheduled_background" }
  });

  runBackgroundTask(`TradingView notification dispatch for ${signal.symbol}`, async () => {
    await dispatchSignalNotifications(signal, effectiveSignal);
  });
}

async function handleSubscribe(req, res) {
  const body = await parseBody(req);
  // Newsletter signup is not a trial entitlement. Reject before changing a
  // subscriber or sending email until a durable trial lifecycle exists.
  if (body.startTrial || body.trialPlan || body.trialDays) {
    sendJson(res, 503, { error: "trial_not_available", trialActivated: false });
    return;
  }
  const email = String(body.email || "").trim().toLowerCase();

  if (!emailIsValid(email)) {
    sendJson(res, 422, { error: "valid_email_required" });
    return;
  }

  const existing = subscribers.find((subscriber) => subscriber.email === email);
  if (!hasMasterSecret(req, body) && (existing || (persistence.enabled && await trialStore.paidPlan(email) !== "free"))) {
    // Email alone must neither expose nor modify an existing account.
    sendJson(res, 202, { subscribed: true, message: "Request received. Use verified account access to manage an existing membership." });
    return;
  }
  const existingPlan = normalizePlan(existing?.plan || "free");
  const requestedPlan = body.plan === undefined ? existingPlan : normalizePlan(body.plan);
  const isPlanChange = requestedPlan !== existingPlan;
  const canSetRequestedPlan = requestedPlan === "free" || !isPlanChange || hasMasterSecret(req, body);
  const plan = existingPlan !== "free" && !hasMasterSecret(req, body) ? existingPlan : canSetRequestedPlan ? requestedPlan : existingPlan;
  const upgradeRequired = requestedPlan !== plan && requestedPlan !== "free";
  const { record, watchlistResult } = buildSubscriberRecord(email, body, existing, plan);

  saveSubscriberRecord(record);
  if (!existing) {
    runBackgroundTask(`Welcome email for ${email}`, async () => {
      await sendWelcomeEmail({ subscriber: record });
    });
  }

  sendJson(res, 201, {
    subscribed: true,
    subscriber: publicSubscriber(record),
    requestedPlan,
    upgradeRequired,
    checkout: upgradeRequired
      ? { configured: false, provider: "disabled", url: null, reason: "verified_account_required", message: "Verify your email before starting a paid checkout." }
      : null,
    rejectedWatchlist: watchlistResult.rejected,
    quota: quotaSnapshot()
  });
}

async function handleBillingCheckout(req, res) {
  const body = await parseBody(req);
  const email = String(body.email || "").trim().toLowerCase();
  const plan = normalizePlan(body.plan);

  if (plan === "free") {
    sendJson(res, 422, { error: "paid_plan_required" });
    return;
  }

  if (!emailIsValid(email)) {
    sendJson(res, 422, { error: "valid_email_required" });
    return;
  }

  if (publicCheckoutEnabled()) {
    await requireTrialReady();
    if (billing.mode === "live" && !await liveTaxCheckoutReady()) {
      throw Object.assign(new Error("billing_live_not_ready"), { status: 503 });
    }
    const verifiedEmail = await trials.identity(bearerToken(req));
    if (verifiedEmail !== email) {
      sendJson(res, 403, { error: "verified_email_mismatch" });
      return;
    }
    if (!billing.enabled) throw Object.assign(new Error("billing_unavailable"), { status: 503 });
    const status = await billing.status(bearerToken(req));
    if (!status.managed && await legacyPaidPlan(email) !== "free") throw Object.assign(new Error("billing_existing_membership_needs_migration"), { status: 409 });
    const checkout = await billing.checkout(bearerToken(req), body.plan);
    sendJson(res, 200, { checkout });
    return;
  }

  sendJson(res, 200, {
    email,
    checkout: await checkoutPayload(plan, {
      email,
      locale: body.locale,
      watchlist: body.watchlist
    })
  });
}

async function handleStripeWebhook(req, res) {
  const rawBody = await readRawBody(req);

  try {
    verifyStripeWebhookSignature(rawBody, req.headers["stripe-signature"], stripeWebhookSecret());
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return;
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch (error) {
    sendJson(res, 400, { error: "invalid_stripe_event_json" });
    return;
  }

  if (!billing.enabled) throw Object.assign(new Error("billing_unavailable"), { status: 503 });
  const risk = billingRisks ? await billingRisks.receive(event) : null;
  if (!risk?.received && billingWebhookInbox) {
    const queued = await billingWebhookInbox.receive(event);
    sendJson(res, 200, { received: true, eventType: event.type, result: { updated: false, reason: queued.reason } });
    return;
  }
  const result = risk?.received ? { updated: false, reason: risk.reason } : await billing.event(event);
  await etax.enqueue?.(event, result);
  // This mirror only discovers recipients. Every entitlement read/delivery resolves
  // the authoritative, mode-scoped billing record again before using its plan.
  if (result.email) await syncBillingSubscriber(result.email);
  rememberStripeEvent(event, result);
  persistStripeEvent(event, result);

  sendJson(res, 200, {
    received: true,
    eventType: event.type,
    result: { updated: result.updated, reason: result.reason || null }
  });
}

async function syncBillingSubscriber(email) {
  const status = await billing.reconcileEmail(email);
  if (!status.managed) return;
  const existing = subscribers.find(record => record.email === email);
  const { record } = buildSubscriberRecord(email, {}, existing, status.plan);
  record.billing = { ...(existing?.billing || {}), provider: "stripe", version: 2, mode: status.mode };
  // The JSON file is a recipient index, not proof of paid access.
  saveSubscriberRecord(record);
}

async function resolveBillingSubscriber(subscriber) {
  if (!billing.enabled) return subscriber;
  if (billing.mode === "test" && subscriber.email !== "savepulse.cloud@gmail.com") throw Object.assign(new Error("billing_test_mailbox_required"), { status: 403 });
  const status = await billing.reconcileEmail(subscriber.email);
  return status.managed ? { ...subscriber, plan: status.plan } : subscriber.billing?.version === 2 ? { ...subscriber, plan: "free" } : subscriber;
}

async function handleAdminSubscriberPlan(req, res) {
  const body = await parseBody(req);

  if (!hasMasterSecret(req, body)) {
    sendJson(res, 401, { error: "unauthorized_admin_update" });
    return;
  }

  const email = String(body.email || "").trim().toLowerCase();
  if (!emailIsValid(email)) {
    sendJson(res, 422, { error: "valid_email_required" });
    return;
  }

  const existing = subscribers.find((subscriber) => subscriber.email === email);
  const plan = normalizePlan(body.plan || existing?.plan || "free");
  const { record, watchlistResult } = buildSubscriberRecord(email, body, existing, plan);

  saveSubscriberRecord(record);

  sendJson(res, 200, {
    updated: true,
    subscriber: publicSubscriber(record),
    rejectedWatchlist: watchlistResult.rejected
  });
}

async function handleBusinessInvoice(req, res) {
  const body = await parseBody(req);

  if (!hasAdminSecret(req) && !hasMasterSecret(req, body)) {
    sendJson(res, 401, { error: "unauthorized_business_invoice" });
    return;
  }

  const email = String(body.email || "").trim().toLowerCase();

  if (!emailIsValid(email)) {
    sendJson(res, 422, { error: "valid_email_required" });
    return;
  }

  const subscriber = subscribers.find((record) => record.email === email);
  if (!subscriber || normalizePlan(subscriber.plan) !== "business") {
    sendJson(res, 403, {
      error: "business_plan_required",
      upgradeRequired: true,
      message: "Invoice tracking is available on the Business plan."
    });
    return;
  }

  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    sendJson(res, 422, { error: "positive_amount_required" });
    return;
  }

  const dueDate = parseDateOnly(body.dueDate);
  if (!dueDate) {
    sendJson(res, 422, { error: "valid_due_date_required" });
    return;
  }

  const symbol = invoiceSymbol(body.currency, body.targetCurrency || "THB");
  if (!symbol) {
    sendJson(res, 422, {
      error: "unsupported_invoice_currency_pair",
      supportedAssets: TRACKED_ASSETS
    });
    return;
  }

  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    subscriberId: subscriber.id,
    email,
    amount,
    currency: String(body.currency || "").trim().toUpperCase(),
    targetCurrency: String(body.targetCurrency || "THB").trim().toUpperCase(),
    symbol,
    dueDate: dueDate.toISOString(),
    vendor: String(body.vendor || "").slice(0, 80),
    note: String(body.note || "").slice(0, 240),
    createdAt: now,
    updatedAt: now
  };

  invoices.push(record);
  saveJson(INVOICES_FILE, invoices);

  sendJson(res, 201, {
    created: true,
    invoice: record,
    exposure: invoiceExposure(record)
  });
}

function handleListBusinessInvoices(req, url, res) {
  if (!hasAdminSecret(req) && !hasMasterSecret(req)) {
    sendJson(res, 401, { error: "unauthorized_business_invoices" });
    return;
  }

  const email = String(url.searchParams.get("email") || "").trim().toLowerCase();

  if (!emailIsValid(email)) {
    sendJson(res, 422, { error: "valid_email_required" });
    return;
  }

  const subscriber = subscribers.find((record) => record.email === email);
  if (!subscriber || normalizePlan(subscriber.plan) !== "business") {
    sendJson(res, 403, {
      error: "business_plan_required",
      upgradeRequired: true
    });
    return;
  }

  const records = invoices.filter((invoice) => invoice.email === email);
  sendJson(res, 200, {
    invoices: records,
    exposures: records.map(invoiceExposure),
    generatedAt: new Date().toISOString()
  });
}

async function handleNotificationFlush(req, res) {
  const body = await parseBody(req);

  if (!WEBHOOK_SECRET || incomingSecret(req, body) !== WEBHOOK_SECRET) {
    sendJson(res, 401, { error: "unauthorized_notification_flush" });
    return;
  }

  const flushed = await flushNotificationQueue();
  sendJson(res, 200, {
    flushed,
    queue: publicNotificationSummary()
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/v1/billing/catalog") {
      if (!publicCheckoutEnabled() || !billing.enabled || (billing.mode === "live" && !await liveTaxCheckoutReady())) {
        sendJson(res, 200, { enabled: false, plans: [], noCardTrialUrl: "/trial/" }); return;
      }
      sendJson(res, 200, await billing.catalog()); return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/billing/company-review") {
      await requireTrialReady();
      if (!publicCheckoutEnabled()) { sendJson(res, 503, { error: "billing_unavailable" }); return; }
      const review = await billing.requestCompanyReview(bearerToken(req), await parseBody(req));
      sendJson(res, 202, { companyReview: review }); return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/billing/profile") {
      await requireTrialReady();
      sendJson(res, 200, await billing.saveProfile(bearerToken(req), await parseBody(req))); return;
    }
    if (url.pathname === "/api/v1/billing/status" || url.pathname === "/api/v1/billing/portal") {
      await requireTrialReady();
      const token = bearerToken(req);
      if (req.method === "GET" && url.pathname.endsWith("/status")) {
        const status = await billing.status(token);
        await syncBillingSubscriber(await trials.identity(token));
        sendJson(res, 200, status); return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/portal")) { sendJson(res, 200, await billing.portal(token)); return; }
      sendJson(res, 405, { error: "method_not_allowed" }); return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/business/materials") {
      const token = bearerToken(req);
      if (!token) return sendJson(res, 401, {error:"authentication_required"});
      await requireTrialReady();
      const access = await trials.status(token);
      const { materialsFor } = require("./src/materials");
      return sendJson(res, 200, {materials:materialsFor(access, signalsBySymbol)});
    }
    if (url.pathname.startsWith("/api/v1/trial/")) {
      res.setHeader("cache-control", "no-store");
      if (req.method === "GET" && url.pathname === "/api/v1/trial/readiness") {
        await trialProbe;
        const scheduler = trialDatabaseReady ? await trialStore.get("trial-tick-lock") : null;
        sendJson(res, 200, { ready: trialDatabaseReady, database: trialDatabaseReady ? "verified" : "unavailable", emailConfigured: trialConfigured, lastSchedulerRun: scheduler?.until ? new Date(scheduler.until - 60000).toISOString() : null, release: process.env.RENDER_GIT_COMMIT || "local", autoRenew: false });
        return;
      }
      await requireTrialReady();
      const token = bearerToken(req);
      if (req.method === "GET" && url.pathname === "/api/v1/trial/status") {
        sendJson(res, 200, await trials.status(token)); return;
      }
      if (req.method === "POST") {
        const body = await parseBody(req);
        let result;
        if (url.pathname === "/api/v1/trial/code") result = await trials.requestCode(body.email, process.env.NODE_ENV === "production" ? String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").at(-1).trim() : req.socket.remoteAddress);
        else if (url.pathname === "/api/v1/trial/verify") result = await trials.verify(body.email, body.code);
        else if (url.pathname === "/api/v1/trial/start") result = await trials.start(token);
        else if (url.pathname === "/api/v1/trial/cancel") result = await trials.cancel(token);
        else if (url.pathname === "/api/v1/trial/logout") result = await trials.logout(token);
        else if (url.pathname === "/api/v1/trial/tick") result = await trials.tick();
        else if (url.pathname === "/api/v1/trial/qa-reminder") result = await trials.qaReminder(token);
        else { sendJson(res, 404, { error: "not_found" }); return; }
        sendJson(res, 200, result); return;
      }
      sendJson(res, 405, { error: "method_not_allowed" }); return;
    }
    if (req.method === "HEAD" && url.pathname === "/api/v1/health") {
      sendEmpty(res, 200);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/health") {
      sendJson(res, 200, {
        ok: true,
        name: "SavePulse Analytics Network",
        now: new Date().toISOString(),
        queue: publicNotificationSummary()
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/plans") {
      sendJson(res, 200, {
        plans: publicPlans(),
        generatedAt: new Date().toISOString()
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/assets") {
      sendJson(res, 200, {
        assets: listAssets().map(asset => ["XAUTHB", "BTCTHB", "XAUUSD", "BTCUSD"].includes(asset.symbol) ? { symbol: asset.symbol, price: asset.price, receivedAt: asset.receivedAt, premium: true } : asset),
        quota: quotaSnapshot(),
        plans: publicPlans(),
        generatedAt: new Date().toISOString()
      });
      return;
    }

    if (req.method === "GET" && (url.pathname === "/email-preview" || url.pathname.startsWith("/email-preview/"))) {
      handleEmailPreview(url, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/status") {
      const rawSymbol = String(url.searchParams.get("symbol") || "").trim();
      if (!rawSymbol) {
        sendJson(res, 400, { error: "symbol_required" });
        return;
      }

      const symbol = normalizeSymbol(rawSymbol);
      if (["XAUTHB", "BTCTHB", "XAUUSD", "BTCUSD"].includes(symbol)) {
        const access = await trials.status(bearerToken(req));
        if (!isAssetAllowedForPlan(symbol, access.plan)) { sendJson(res, 403, { error: "premium_access_required" }); return; }
      }
      const signal = signalsBySymbol[symbol] || createDefaultSignal(symbol);

      const userFromCurrency =
        url.searchParams.get("from") ||
        url.searchParams.get("user_from_currency") ||
        url.searchParams.get("fromCurrency");
      const userToCurrency =
        url.searchParams.get("to") ||
        url.searchParams.get("user_to_currency") ||
        url.searchParams.get("toCurrency");
      const responseSignal = publicSignal(signal);
      const response = { signal: responseSignal };

      if (userFromCurrency && userToCurrency) {
        response.userFacing = userFacingSignal(responseSignal, userFromCurrency, userToCurrency);
      }

      sendJson(res, 200, response);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/notifications/summary") {
      sendJson(res, 200, {
        queue: publicNotificationSummary(),
        generatedAt: new Date().toISOString()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/admin/billing/tax-invoice-draft") {
      res.setHeader("cache-control", "no-store");
      if (!hasAdminSecret(req)) { sendJson(res, 401, { error: "unauthorized_admin_billing" }); return; }
      const body = await parseBody(req);
      if (billing.mode === "live") {
        if (process.env.BILLING_DOMESTIC_VAT_ENABLED !== "true") {
          sendJson(res, 503, { error: "billing_live_tax_configuration_required" });
          return;
        }
        const draft = await buildVerifiedLiveTaxInvoiceDraft({
          invoiceId: body.invoiceId,
          paidInvoice: billing.paidInvoiceForTaxDraft,
          getBotRate: createBotTaxFx({ token: process.env.BOT_EXCHANGE_RATE_API_KEY, store: trialStore }),
        });
        sendJson(res, 200, { draft, html: renderThaiTaxInvoiceDraft(draft) });
        return;
      }
      const payment = await billing.paidInvoiceForTaxDraft(body.invoiceId);
      const draft = buildThaiTaxInvoiceDraft({ payment, customer: body.customer, fx: body.fx, treatment: body.treatment });
      sendJson(res, 200, { draft, html: renderThaiTaxInvoiceDraft(draft) }); return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/admin/billing-readiness") {
      if (!hasAdminSecret(req)) {
        sendJson(res, 401, { error: "unauthorized_admin_readiness" });
        return;
      }

      sendJson(res, 200, billingReadinessSnapshot());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/admin/billing/webhook-worker") {
      res.setHeader("cache-control", "no-store");
      const expected = process.env.BILLING_WORKER_KEY || "";
      const provided = String(req.headers["x-savepulse-worker-token"] || "");
      if (!/^[a-f0-9]{64}$/.test(expected)) { sendJson(res, 503, { error: "billing_worker_not_configured" }); return; }
      if (!/^[a-f0-9]{64}$/.test(provided) || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
        sendJson(res, 401, { error: "authentication_required" }); return;
      }
      if (url.searchParams.has("taxFxDate")) {
        const getRate = createBotTaxFx({ token: process.env.BOT_EXCHANGE_RATE_API_KEY });
        const { rateDate, thbPerUsd } = await getRate(url.searchParams.get("taxFxDate"));
        sendJson(res, 200, { ok: true, rateDate, thbPerUsd });
        return;
      }
      if (!billingWebhookInbox) { sendJson(res, 503, { error: "billing_queue_disabled" }); return; }
      // A scheduled request drains one job. Account leases still fence overlap
      // with the in-process worker; ingress never waits for this call.
      const result = await billingWebhookInbox.tick({ limit: 1 });
      // Send the provider acknowledgement before the potentially slow PDF validator.
      if (etax.configured) etax.tick().catch(() => console.warn("e-Tax worker failed; job retained."));
      sendJson(res, 200, { ...result, queueHealth: await billingWebhookInbox.summary(), etaxConfigured: etax.configured, emailsSent: 0 }); return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/admin/billing/webhook-queue") {
      res.setHeader("cache-control", "no-store");
      if (!hasAdminSecret(req)) { sendJson(res, 401, { error: "unauthorized_admin_billing" }); return; }
      if (!billingWebhookInbox) { sendJson(res, 503, { error: "billing_queue_disabled" }); return; }
      sendJson(res, 200, await billingWebhookInbox.summary()); return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/admin/billing/risk-review") {
      res.setHeader("cache-control", "no-store");
      if (!hasAdminSecret(req)) { sendJson(res, 401, { error: "unauthorized_admin_billing" }); return; }
      await requireTrialReady();
      if (!billingRisks) { sendJson(res, 503, { error: "billing_unavailable" }); return; }
      sendJson(res, 200, await billingRisks.summary()); return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/admin/billing/live-preflight") {
      res.setHeader("cache-control", "no-store");
      if (!hasAdminSecret(req)) { sendJson(res, 401, { error: "unauthorized_admin_billing" }); return; }
      sendJson(res, 200, await inspectLiveBilling({ env: process.env, get: createLivePreflightReader() })); return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/admin/latest-signals") {
      if (!hasAdminSecret(req)) {
        sendJson(res, 401, { error: "unauthorized_admin_latest_signals" });
        return;
      }

      sendJson(res, 200, latestSignalsSnapshot());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/admin/stripe-events") {
      if (!hasAdminSecret(req)) {
        sendJson(res, 401, { error: "unauthorized_admin_stripe_events" });
        return;
      }

      sendJson(res, 200, await stripeEventsSnapshot(url.searchParams.get("limit")));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/webhook/tradingview") {
      await handleWebhook(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/subscribe") {
      await handleSubscribe(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/billing/checkout") {
      await handleBillingCheckout(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/billing/webhook") {
      await handleStripeWebhook(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/admin/subscribers/plan") {
      await handleAdminSubscriberPlan(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/notifications/flush") {
      await handleNotificationFlush(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/business/invoices") {
      await handleBusinessInvoice(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/business/invoices") {
      handleListBusinessInvoices(req, url, res);
      return;
    }

    if (req.method === "GET") {
      serveStatic(req, res, url.pathname);
      return;
    }

    sendJson(res, 405, { error: "method_not_allowed" });
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message });
  }
}

const server = http.createServer(handleRequest);
const trialTimer = setInterval(() => {
  if (trialDatabaseReady) trials.tick().catch(() => console.warn("Trial scheduler failed; retry pending."));
  if (trialDatabaseReady && billingRisks) billingRisks.tick().catch(() => console.warn("Billing risk review scheduler failed; retry pending."));
  if (billingWebhookInbox) billingWebhookInbox.tick().catch(() => console.warn("Billing webhook worker failed; retry pending."));
  if (billingWebhookInbox && etax.configured) etax.tick().catch(() => console.warn("e-Tax worker failed; job retained."));
}, 60000);
trialTimer.unref();
const notificationTimer = setInterval(() => {
  flushNotificationQueue().catch((error) => {
    console.warn(`Notification queue flush failed: ${error.message}`);
  });
}, 60 * 1000);

if (typeof notificationTimer.unref === "function") {
  notificationTimer.unref();
}

if (!WEBHOOK_SECRET) {
  console.warn("WEBHOOK_SECRET is not configured. TradingView webhook writes will be rejected.");
}

server.listen(PORT, HOST, () => {
  console.log(`SavePulse running on http://${HOST}:${PORT}`);
});

module.exports = {
  applyStripeEvent,
  billingReadinessSnapshot,
  checkoutPayload,
  checkoutPriceIdForPlan,
  dispatchSignalNotifications,
  flushNotificationQueue,
  handleRequest,
  latestSignalsSnapshot,
  listAssets,
  listStoredSignals,
  publicNotificationSummary,
  publicCheckoutEnabled,
  quotaSnapshot,
  resolveBillingSubscriber,
  safeStripeEventSummary,
  server,
  stripeEventsSnapshot,
  updateSubscriberPlanFromBilling,
  verifyStripeWebhookSignature
};
