/**
 * Confirm which Adapta catalog key the OmniRoute adapter actually forwards for a
 * given client-facing model id (mapped vs. unmapped → fallback).
 */
import Database from "better-sqlite3";
import os from "node:os";
import path from "node:path";
import { AdaptaWebExecutor } from "../../open-sse/executors/adapta-web.ts";
import { MODEL_KEY_MAP } from "../../open-sse/executors/adapta-web/modelKeys.ts";
import { decrypt } from "../../src/lib/db/encryption.ts";

const db = new Database(path.join(os.homedir(), ".omniroute", "storage.sqlite"), {
  readonly: true,
});
const row = db
  .prepare(
    "select api_key from provider_connections where provider = 'adapta-web' and is_active = 1 limit 1"
  )
  .get() as { api_key: string } | undefined;
db.close();
if (!row) throw new Error("no adapta-web connection");
const plain = String(decrypt(row.api_key) ?? "").replace(/^__client=/, "");

const target = process.argv.slice(2);
for (const model of target) {
  const ex = new AdaptaWebExecutor();
  const out = await ex.execute({
    model,
    stream: false,
    credentials: { apiKey: plain },
    body: { messages: [{ role: "user", content: "Reply with exactly: blue lantern" }] },
  });
  const forwarded = (out.transformedBody as { modelAi?: string })?.modelAi;
  const status = out.response.status;
  const mapped = Object.values(MODEL_KEY_MAP).includes(String(forwarded));
  console.log(
    `${model.padEnd(26)} HTTP ${status}  forwarded=${forwarded}  ${mapped ? "(catalog key)" : "(fallback/auto)"}`
  );
}
