"use strict";

const SENDER = "savepulse.cloud@gmail.com";
const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

function createGmailEtaxSender({ clientId, clientSecret, refreshToken, fetchImpl = globalThis.fetch }) {
  const configured = Boolean(clientId && clientSecret && refreshToken);

  async function getHeaders() {
    if (!configured) throw Error("etax_gmail_not_configured");
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token",
      }),
    });
    const token = response.ok ? await response.json() : {};
    if (!token.access_token || (token.scope && !token.scope.split(" ").includes(SEND_SCOPE))) {
      throw Error("etax_gmail_authorization_required");
    }
    const headers = { authorization: `Bearer ${token.access_token}` };
    const identity = await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
      headers, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    const account = identity.ok ? await identity.json() : {};
    if (account.email !== SENDER || account.email_verified !== true) throw Error("etax_gmail_sender_mismatch");
    return headers;
  }

  async function prepare(message) {
    if (!Buffer.isBuffer(message) || !message.length || message.length > 3_000_000) throw Error("etax_gmail_message_invalid");
    const headers = await getHeaders();
    return async () => {
      const sent = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ raw: message.toString("base64url") }),
      });
      const result = sent.ok ? await sent.json() : {};
      if (typeof result.id !== "string" || !result.id || (result.labelIds && !result.labelIds.includes("SENT"))) {
        throw Error("etax_gmail_submission_unconfirmed");
      }
      return result.id;
    };
  }
  return { configured, prepare, verify: async () => { await getHeaders(); } };
}

module.exports = { createGmailEtaxSender };
