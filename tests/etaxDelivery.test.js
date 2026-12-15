"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { createEtaxDelivery } = require("../src/etaxDelivery");
const { createGmailEtaxSender } = require("../src/gmailEtaxSender");

const invoiceId = "in_sandbox";
const sender = "savepulse.cloud@gmail.com";
function fixture(prepare, initial = {}) {
  let time = 100000;
  let row = {
    invoiceId, mode: "test", state: "issued", version: 1,
    document: { sourceInvoiceId: invoiceId, invoiceNumber: "TEST-SP-TI-202612-000009", paymentMode: "test", issued: true },
    ...initial,
  };
  const store = {
    async get() { return structuredClone(row); },
    async cas(key, version, next) {
      if (row.version !== version) return false;
      row = structuredClone(next);
      return true;
    },
  };
  const worker = () => createEtaxDelivery({ store, keyFor: id => id, mode: "test", prepare, now: () => time });
  return { worker, row: () => row, advance: ms => { time += ms; } };
}

test("parallel ticks and restarts submit a numbered invoice exactly once", async () => {
  let sent = 0;
  const f = fixture(async () => async () => { sent++; return "gmail-123"; });
  await Promise.all(Array.from({length: 5}, () => f.worker().deliver(invoiceId)));
  assert.equal(f.row().etaxDelivery.status, "submitted");
  assert.equal(f.row().etaxDelivery.gmailId, "gmail-123");
  assert.equal(await f.worker().deliver(invoiceId), "submitted");
  assert.equal(sent, 1);
});

test("failure before submission can retry but an ambiguous Gmail request goes to review", async () => {
  let attempts = 0;
  const f = fixture(async () => {
    if (!attempts++) throw Error("renderer busy");
    return async () => { throw Error("response lost"); };
  });
  assert.equal(await f.worker().deliver(invoiceId), "retry");
  assert.equal(await f.worker().deliver(invoiceId), "retry");
  assert.equal(attempts, 1);
  f.advance(60001);
  assert.equal(await f.worker().deliver(invoiceId), "review");
  assert.equal(await f.worker().deliver(invoiceId), "review");
  assert.equal(attempts, 2);
});

test("a stale sending claim and an unrelated or unissued invoice cannot produce mail", async () => {
  const prepare = async () => assert.fail("must not prepare an invoice");
  assert.equal(await fixture(prepare, { etaxDelivery: { status:"sending", leaseUntil:1 } }).worker().deliver(invoiceId), "review");
  assert.equal(await fixture(prepare, { mode:"live" }).worker().deliver(invoiceId), "skipped");
  assert.equal(await fixture(prepare, { state:"pending" }).worker().deliver(invoiceId), "skipped");
});

test("binds authorization to the registered sender and submits a raw RFC 5322 message", async () => {
  const calls = [];
  const gmail = createGmailEtaxSender({
    clientId: "oauth-client", clientSecret: "oauth-secret", refreshToken: "refresh",
    fetchImpl: async (url, request) => {
      calls.push([url, request]);
      if (url.includes("/token")) return Response.json({ access_token:"access", scope:"https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email" });
      if (url.endsWith("/userinfo")) return Response.json({ email:sender, email_verified:true });
      return Response.json({id:"abc", labelIds:["SENT"]});
    },
  });
  const mime = Buffer.from("From: savepulse.cloud@gmail.com\r\n\r\nInvoice");
  const send = await gmail.prepare(mime);
  assert.equal(calls.length, 2);
  assert.equal(await send(), "abc");
  assert.equal(calls[2][0], "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
  assert.equal(calls[2][1].headers.authorization, "Bearer access");
  assert.equal(JSON.parse(calls[2][1].body).raw, mime.toString("base64url"));
});

test("refuses to submit if OAuth resolved to a different Google account", async () => {
  const gmail = createGmailEtaxSender({ clientId:"id", clientSecret:"secret", refreshToken:"refresh",
    fetchImpl: async url => url.includes("/token") ? Response.json({access_token:"access", scope:"https://www.googleapis.com/auth/gmail.send"})
      : Response.json({email:"someone@example.com",email_verified:true}) });
  await assert.rejects(gmail.prepare(Buffer.from("mail")), /etax_gmail_sender_mismatch/);
});
