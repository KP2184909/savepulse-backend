"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { accessSync, constants } = require("node:fs");
const { mkdtemp, rm, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createTaxDocumentJobs } = require("./taxDocumentJobs");
const { createTaxDocumentLedger } = require("./taxDocumentLedger");
const { createEtaxDelivery } = require("./etaxDelivery");
const { createGmailEtaxSender } = require("./gmailEtaxSender");

const execFileAsync = promisify(execFile);
const UAT_BUYER = "piyathanin@gmail.com";

function canRead(pathname, permissions) {
  if (!pathname || !path.isAbsolute(pathname)) return false;
  try { accessSync(pathname, permissions); return true; } catch (_) { return false; }
}

async function exportEmail(document, recipient, { python, renderer, chrome, verapdf, schemaDir, mode, javaHome }) {
  const directory = await mkdtemp(path.join(tmpdir(), "savepulse-etax-"));
  try {
    const source = path.join(directory, "issued.json");
    await writeFile(source, JSON.stringify({ ...document, recipient }), { flag: "wx", mode: 0o600 });
    const entry = path.join(__dirname, "../tools/etax_sandbox_invoice.py");
    // The renderer sees only its local input and executable paths, not OAuth or Stripe secrets.
    const env = { PATH: process.env.PATH, LANG: process.env.LANG, ...(javaHome ? { JAVA_HOME: javaHome } : {}) };
    try {
      const args = ["-B", entry, source, directory, "--schema-dir", schemaDir, "--renderer", renderer,
        "--verapdf", verapdf, "--mode", mode];
      if (renderer === "chrome") args.push("--chrome", chrome);
      await execFileAsync(python, args, { timeout: 150000, maxBuffer: 65536, env });
    } catch (_) {
      throw Error("etax_export_failed");
    }
    return await readFile(path.join(directory, `${document.invoiceNumber}.eml`));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function createEtaxRuntime({ env = process.env, store, mode, source, now = Date.now, render = exportEmail, fetchImpl, issueHere = true }) {
  if (!["test", "live"].includes(mode)) return { configured: false, ready: async () => false };
  const enabled = env.ETAX_ENABLED === "true" && env.ETAX_MODE === mode;
  const liveIssuanceApproved = enabled && mode === "live" && env.ETAX_LIVE_APPROVED === "true";
  const renderer = env.ETAX_RENDERER || "chrome";
  const paths = { python: env.ETAX_PYTHON, renderer, chrome: env.ETAX_CHROME, verapdf: env.ETAX_VERAPDF,
    schemaDir: env.ETAX_SCHEMA_DIR, javaHome: env.JAVA_HOME };
  const after = Date.parse(env.ETAX_START_AFTER);
  const gmail = createGmailEtaxSender({ clientId: env.ETAX_GMAIL_CLIENT_ID, clientSecret: env.ETAX_GMAIL_CLIENT_SECRET,
    refreshToken: env.ETAX_GMAIL_REFRESH_TOKEN, fetchImpl });
  const configured = enabled && (mode === "test" || liveIssuanceApproved) && gmail.configured &&
    Number.isSafeInteger(after) && after > 0 && path.isAbsolute(paths.schemaDir || "") &&
    (renderer === "weasyprint" || (renderer === "chrome" && canRead(paths.chrome, constants.X_OK))) &&
    [paths.python, paths.verapdf].every(p => canRead(p, constants.X_OK)) &&
    ["TaxInvoice_CrossIndustryInvoice_2p0.xsd", "TaxInvoice_Schematron_2p0.sch"]
      .every(f => canRead(path.join(paths.schemaDir, f), constants.R_OK));

  const ledger = createTaxDocumentLedger({ store, mode, source, liveIssuanceApproved, now });
  const jobs = createTaxDocumentJobs({ store, mode, issue: ledger.issue, now });
  const delivery = createEtaxDelivery({ store, mode, keyFor: jobs.keyFor, now, prepare: async (document) => {
    const period = document.paymentDate.slice(0, 7).replace("-", "");
    const issued = await ledger.getIssued(period, document.sourceInvoiceId);
    if (issued.document.invoiceNumber !== document.invoiceNumber) throw Error("tax_document_mismatch");
    if (mode === "test" && issued.recipient !== "savepulse.cloud@gmail.com") throw Error("etax_uat_recipient_mismatch");
    const recipient = mode === "test" ? UAT_BUYER : issued.recipient;
    const message = await render(issued.document, recipient, { ...paths, mode });
    return gmail.prepare(message);
  } });

  async function enqueue(event, billingResult) {
    if (!enabled || event.livemode !== (mode === "live") || !billingResult?.email) return;
    if (!["invoice.paid", "invoice.payment_succeeded"].includes(event.type)) return;
    const invoice = event.data?.object;
    if (invoice?.status !== "paid" || !Number.isSafeInteger(invoice.amount_paid) || invoice.amount_paid <= 0) return;
    if (!Number.isSafeInteger(event.created) || !Number.isSafeInteger(after) || event.created * 1000 < after) return;
    await jobs.enqueue(invoice.id);
  }

  let running = false;
  let verifiedUntil = 0;
  let verifying;
  async function ready() {
    if (!configured) return false;
    if (verifiedUntil > now()) return true;
    if (!verifying) {
      const checks = [gmail.verify()];
      if (renderer === "weasyprint") {
        checks.push(execFileAsync(paths.python, ["-B", "-c", "from weasyprint import HTML"], {
          timeout: 5000, maxBuffer: 8192, env: { PATH: process.env.PATH, LANG: process.env.LANG }
        }));
      }
      verifying = Promise.all(checks).then(() => {
        verifiedUntil = now() + 5 * 60000;
        return true;
      }).catch(() => false).finally(() => { verifying = undefined; });
    }
    return verifying;
  }

  async function tick() {
    if (!configured || running) return { configured, submitted: 0, review: 0 };
    running = true;
    let submitted = 0;
    let review = 0;
    try {
      if (issueHere) {
        for (const job of await store.taxJobRows(mode, false, after, now())) {
          if ((await jobs.run(job.invoiceId)).state === "review") review++;
        }
      }
      // Limit the expensive PDF and Gmail step to one invoice per worker tick.
      const waiting = await store.taxJobRows(mode, true, after, now());
      if (waiting[0]) {
        const result = await delivery.deliver(waiting[0].invoiceId);
        if (result === "submitted") submitted++;
        if (result === "review") review++;
      }
      return { configured, submitted, review };
    } finally {
      running = false;
    }
  }

  return { configured, ready, enqueue, tick };
}

module.exports = { createEtaxRuntime };
