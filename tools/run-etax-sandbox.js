"use strict";

const { createTrialStore } = require("../src/trialLifecycle");
const { createEtaxRuntime } = require("../src/etaxRuntime");

async function main() {
  if (process.env.SUPABASE_URL !== "https://sktzydyiwqylpstxjicf.supabase.co" || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw Error("sandbox_database_required");
  }
  const worker = createEtaxRuntime({ mode: "test", store: createTrialStore(), issueHere: false });
  if (!worker.configured) throw Error("etax_sandbox_not_configured");
  const result = await worker.tick();
  console.log(JSON.stringify(result));
  if (result.review) process.exitCode = 1;
}

main().catch(() => {
  console.error("The Sandbox e-Tax worker is unavailable. Check its database and Gmail deployment settings.");
  process.exitCode = 1;
});
