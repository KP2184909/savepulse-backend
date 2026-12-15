"use strict";

const { randomUUID } = require("node:crypto");
const PREPARATION_LEASE_MS = 180000;
const SUBMISSION_LEASE_MS = 60000;

function createEtaxDelivery({ store, keyFor, mode, prepare, now = Date.now }) {
  if (!["test", "live"].includes(mode)) throw Error("tax_document_mode_required");
  const number = mode === "test" ? /^TEST-SP-TI-\d{6}-\d{6}$/ : /^SP-TI-\d{6}-\d{6}$/;

  async function update(key, transition) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const row = await store.get(key);
      const next = transition(row);
      if (!next) return row;
      if (await store.cas(key, row.version, { ...row, version: row.version + 1, etaxDelivery: next })) {
        return { ...row, etaxDelivery: next };
      }
    }
    throw Error("tax_document_storage_busy");
  }

  async function deliver(invoiceId) {
    const key = keyFor(invoiceId);
    const owner = randomUUID();
    const row = await update(key, current => {
      const doc = current?.document;
      if (current?.state !== "issued" || current.mode !== mode || doc?.paymentMode !== mode ||
          !doc.issued || doc.sourceInvoiceId !== invoiceId || !number.test(doc.invoiceNumber)) return null;
      const old = current.etaxDelivery || {};
      if (["submitted", "review"].includes(old.status) || old.leaseUntil > now() || old.retryAt > now()) return null;
      if (old.status === "sending") {
        return { status: "review", reason: "etax_submission_interrupted", attempts: old.attempts };
      }
      return { status: "preparing", owner, leaseUntil: now() + PREPARATION_LEASE_MS, attempts: (old.attempts || 0) + 1 };
    });
    const claim = row?.etaxDelivery;
    if (claim?.owner !== owner) return claim?.status || "skipped";

    let submit;
    try {
      submit = await prepare(row.document, row.recipient);
    } catch (_) {
      const result = await update(key, current => {
        if (current.etaxDelivery?.owner !== owner) return null;
        if (claim.attempts >= 5) return { status: "review", reason: "etax_preparation_failed", attempts: claim.attempts };
        return { status: "retry", retryAt: now() + (60000 * 2 ** (claim.attempts - 1)), attempts: claim.attempts };
      });
      return result.etaxDelivery.status;
    }

    const sending = await update(key, current => {
      const old = current.etaxDelivery;
      if (old?.owner !== owner || old.status !== "preparing" || old.leaseUntil <= now()) return null;
      return { ...old, status: "sending", leaseUntil: now() + SUBMISSION_LEASE_MS };
    });
    if (sending.etaxDelivery?.owner !== owner || sending.etaxDelivery.status !== "sending") return sending.etaxDelivery.status;

    // A crash or lost response after calling Gmail is uncertain. Never send
    // the same legal document again automatically from that state.
    let gmailId;
    try { gmailId = await submit(); } catch (_) { /* State remains ambiguous. */ }
    const result = await update(key, current => {
      if (current.etaxDelivery?.owner !== owner || current.etaxDelivery.status !== "sending") return null;
      return gmailId
        ? { status: "submitted", gmailId, submittedAt: now(), attempts: claim.attempts }
        : { status: "review", reason: "etax_submission_unconfirmed", attempts: claim.attempts };
    });
    return result.etaxDelivery.status;
  }

  return { deliver };
}

module.exports = { createEtaxDelivery };
