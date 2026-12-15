"use strict";
const crypto = require("node:crypto");
const { buildThaiCreditNote } = require("./thaiCreditNote");
const fail = code => Object.assign(new Error(code), { status: 503 });
// One CAS write allocates a number AND stores the immutable document. A crash cannot
// allocate the same number to two invoices or store an unnumbered issued document.
function createTaxDocumentLedger({ store, source, refundSource, send, mode, liveIssuanceApproved = false, now = Date.now }) {
  if (!["test", "live"].includes(mode)) throw Error("tax_document_mode_required");
  const digest = value => crypto.createHash("sha256").update(value).digest("hex");
  async function change(key, fn) {
    for (let i = 0; i < 64; i++) {
      const old = await store.get(key);
      const next = fn(old || { version: 0, nextNumber: 1, documents: {} });
      if (!next) return old;
      next.version = (old?.version || 0) + 1;
      if (old ? await store.cas(key, old.version, next) : await store.insert(key, next)) return next;
    }
    throw fail("tax_document_storage_busy");
  }
  const keyFor = period => `tax-documents:v1:${mode}:${period}`;
  async function issue(invoiceId) {
    if (mode === "live" && !liveIssuanceApproved) throw fail("tax_document_live_issuance_not_approved");
    // Source must independently fetch payment/customer/FX evidence; never use request
    // body amounts, addresses or a caller-supplied "verified" flag as issuance proof.
    const verified = await source(invoiceId);
    const draft = verified?.draft;
    if (!verified?.evidenceVerified || verified.mode !== mode || draft?.status !== "draft" || draft.sourceInvoiceId !== invoiceId || draft.paymentMode !== mode || !verified.recipient || !draft.fx?.sourceUrl || !verified.fxEvidence) throw fail("tax_document_verified_source_required");
    const period = draft.paymentDate?.slice(0, 7).replace("-", "");
    if (!/^\d{6}$/.test(period || "")) throw fail("tax_document_period_required");
    const key = keyFor(period), id = digest(invoiceId);
    const row = await change(key, old => {
      if (old.documents[id]) return null;
      if (old.nextNumber > 999999) throw fail("tax_document_sequence_exhausted");
      const invoiceNumber = `${mode === "test" ? "TEST-" : ""}SP-TI-${period}-${String(old.nextNumber).padStart(6, "0")}`;
      const document = { ...structuredClone(draft), status: "issued", issued: true, invoiceNumber, issuedAt: new Date(now()).toISOString(), evidence: { sourceInvoice: invoiceId, fx: structuredClone(verified.fxEvidence) } };
      return { ...old, nextNumber: old.nextNumber + 1, documents: { ...old.documents, [id]: { document, recipient: verified.recipient, delivery: { status: "pending", attempts: 0 } } } };
    });
    return structuredClone(row.documents[id].document);
  }
  async function deliver(period, invoiceId, refundId) {
    if (mode === "live" && !liveIssuanceApproved) throw fail("tax_document_live_issuance_not_approved");
    if (!/^\d{6}$/.test(period || "") || !/^in_\w+$/.test(invoiceId || "") || (refundId !== undefined && !/^re_\w+$/.test(refundId))) throw fail("tax_document_not_found");
    const key = keyFor(period), id = digest(invoiceId), owner = crypto.randomUUID();
    const creditId = refundId ? digest(refundId) : null;
    const select = item => {
      if (!item || (creditId && !item.credits?.[creditId])) throw fail("tax_document_not_found");
      return {document: creditId ? item.credits[creditId] : item.document, recipient: item.recipient,
        delivery: creditId ? item.creditDeliveries?.[creditId] || {status:"pending",attempts:0} : item.delivery};
    };
    const withDelivery = (item,delivery) => creditId ? {...item,creditDeliveries:{...item.creditDeliveries,[creditId]:delivery}} : {...item,delivery};
    const row = await change(key, old => {
      const item = old.documents[id], job = select(item).delivery;
      if (job.status === "sent") return null;
      if (job.firstAttemptAt && now() - job.firstAttemptAt >= 23 * 3600000) throw fail("tax_document_delivery_needs_review");
      if (job.leaseUntil > now()) throw fail("tax_document_delivery_busy");
      if (job.nextAttemptAt > now()) throw fail("tax_document_delivery_retry_later");
      const delivery={...job,status:"sending",owner,leaseUntil:now()+90000,attempts:job.attempts+1,firstAttemptAt:job.firstAttemptAt || now()};
      return {...old,documents:{...old.documents,[id]:withDelivery(item,delivery)}};
    });
    const item = select(row.documents[id]);
    if (item.delivery.status === "sent") return {sent:true,duplicate:true};
    let result;
    try { result = await send({to:item.recipient,document:structuredClone(item.document),idempotencyKey:`tax-document/${mode}/${item.document.invoiceNumber}`}); }
    catch (_) {
      await change(key, old => {
        const current=old.documents[id],job=select(current).delivery;
        if(job.owner!==owner) return null;
        return {...old,documents:{...old.documents,[id]:withDelivery(current,{...job,status:"failed",leaseUntil:0,lastFailureAt:new Date(now()).toISOString(),nextAttemptAt:now()+Math.min(3600000,60000*2**Math.min(job.attempts-1,6))})}};
      });
      throw fail("tax_document_delivery_failed");
    }
    if(!result?.id) throw fail("tax_document_delivery_unconfirmed");
    await change(key,old=>{
      const current=old.documents[id],job=select(current).delivery;
      if(job.owner!==owner || job.leaseUntil<=now()) throw fail("tax_document_delivery_needs_review");
      return {...old,documents:{...old.documents,[id]:withDelivery(current,{...job,status:"sent",leaseUntil:0,sentAt:new Date(now()).toISOString(),providerId:result.id})}};
    });
    return {sent:true,duplicate:false};
  }
  async function credit(period, invoiceId, refundId) {
    if (mode === "live" && !liveIssuanceApproved) throw fail("tax_document_live_issuance_not_approved");
    if (!/^\d{6}$/.test(period || "") || !/^in_\w+$/.test(invoiceId || "") || !/^re_\w+$/.test(refundId || "") || !refundSource) throw fail("credit_verified_refund_required");
    const verified = await refundSource(invoiceId, refundId);
    if (!verified?.evidenceVerified || verified.refund?.id !== refundId) throw fail("credit_verified_refund_required");
    const key=keyFor(period), id=digest(invoiceId), creditId=digest(refundId);
    const row=await change(key, old => {
      const item=old.documents[id]; if(!item) throw fail("tax_document_not_found");
      if(item.credits?.[creditId]) return null;
      const entries=Object.values(item.credits || {});
      const sum=field=>entries.reduce((total,entry)=>total+entry[field],0);
      const draft=buildThaiCreditNote({original:item.document,refund:verified.refund,review:verified.review,cumulativeUsdCents:sum("sourceGrossUsdCents")+verified.refund.amount,previousGrossSatang:sum("grossSatang"),previousVatSatang:sum("vatSatang"),now:now()});
      const document={...draft,status:"issued",issued:true,invoiceNumber:`${item.document.invoiceNumber}-CN-${String(entries.length+1).padStart(3,"0")}`,issuedAt:new Date(now()).toISOString()};
      return {...old,documents:{...old.documents,[id]:{...item,credits:{...item.credits,[creditId]:document}}}};
    });
    return structuredClone(row.documents[id].credits[creditId]);
  }
  async function getIssued(period, invoiceId) {
    if (!/^\d{6}$/.test(period || "") || !/^in_\w+$/.test(invoiceId || "")) throw fail("tax_document_not_found");
    const item = (await store.get(keyFor(period)))?.documents?.[digest(invoiceId)];
    if (item?.document?.sourceInvoiceId !== invoiceId || item.document.paymentMode !== mode || !item.recipient) {
      throw fail("tax_document_not_found");
    }
    return { document: item.document, recipient: item.recipient };
  }
  return { issue, deliver, credit, getIssued };
}
module.exports = { createTaxDocumentLedger };
