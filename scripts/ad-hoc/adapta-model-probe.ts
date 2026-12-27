#!/usr/bin/env node
/**
 * Probe Adapta's catalog keys directly against the upstream stream endpoint.
 *
 * Reads the stored Adapta `__client` cookie from the local OmniRoute DB, mints a
 * Clerk session JWT, then POSTs one tiny chat per requested catalog key and records
 * the raw SSE so we can see whether the harness honoured `modelAi` or substituted
 * something else.
 *
 * Usage:
 *   node --import tsx/esm scripts/ad-hoc/adapta-model-probe.ts ONE GPT_4O
 *   node --import tsx/esm scripts/ad-hoc/adapta-model-probe.ts --json out.json ONE GPT_4O
 *   node --import tsx/esm scripts/ad-hoc/adapta-model-probe.ts --raw ONE   # dump every SSE frame
 */
import Database from "better-sqlite3";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { decrypt } from "../../src/lib/db/encryption.ts";

const ADAPTA_APP_URL = "https://agent.adapta.one";
const ADAPTA_CLERK_URL = "https://clerk.agent.adapta.one";
const ADAPTA_STREAM_URL = `${ADAPTA_APP_URL}/api/chat/stream/v1`;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

function readCookie() {
  const db = new Database(
    process.env.DATA_DIR
      ? path.join(process.env.DATA_DIR, "storage.sqlite")
      : path.join(os.homedir(), ".omniroute", "storage.sqlite"),
    { readonly: true }
  );
  const row = db
    .prepare(
      "select api_key from provider_connections where provider = 'adapta-web' and is_active = 1 order by created_at desc limit 1"
    )
    .get();
  db.close();
  if (!row?.api_key) throw new Error("no active adapta-web connection in DB");
  const stored = String(row.api_key).trim();
  // Credentials are encrypted at rest ("enc:v1:...") by src/lib/db/encryption.ts.
  const plain = stored.startsWith("enc:v1") ? String(decrypt(stored) ?? "") : stored;
  if (!plain) throw new Error("could not decrypt the adapta-web cookie");
  const raw = plain.trim();
  const eq = raw.indexOf("=");
  return eq > 0 && !raw.startsWith("eyJ") ? raw.slice(eq + 1).trim() : raw;
}

async function mintJwt(cookie) {
  const clientRes = await fetch(`${ADAPTA_CLERK_URL}/v1/client`, {
    headers: { Cookie: `__client=${cookie}`, "User-Agent": USER_AGENT, Origin: ADAPTA_APP_URL },
  });
  if (!clientRes.ok) throw new Error(`clerk /v1/client HTTP ${clientRes.status}`);
  const clientBody = await clientRes.json();
  const sessions = clientBody?.response?.sessions ?? [];
  const active = sessions.find((s) => s.status === "active");
  if (!active?.id) throw new Error("no active Clerk session (cookie expired?)");
  const tokRes = await fetch(`${ADAPTA_CLERK_URL}/v1/client/sessions/${active.id}/tokens`, {
    method: "POST",
    headers: {
      Cookie: `__client=${cookie}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      Origin: ADAPTA_APP_URL,
    },
  });
  if (!tokRes.ok) throw new Error(`clerk /tokens HTTP ${tokRes.status}`);
  const tokBody = await tokRes.json();
  if (typeof tokBody?.jwt !== "string") throw new Error("clerk did not return a jwt");
  return { jwt: tokBody.jwt, sessionId: active.id };
}

function payloadFor(modelKey, prompt) {
  const chatId = crypto.randomUUID();
  return {
    chatId,
    id: chatId,
    isTemporaryChat: true,
    mandatoryTools: [],
    skipImagePromptOptimization: true,
    modelAi: modelKey,
    trigger: "submit-message",
    messages: [
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: prompt }],
      },
    ],
  };
}

/** Parse the SSE body into events + collected text + any model identifiers seen. */
function parseSse(raw) {
  const events = [];
  const textParts = [];
  const modelHints = new Set();
  let buf = raw;
  for (const line of buf.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const body = line.slice(6).trim();
    if (!body) continue;
    let ev;
    try {
      ev = JSON.parse(body);
    } catch {
      continue;
    }
    events.push(ev);
    if (ev.type === "text-delta" && ev.id !== "quick-response")
      textParts.push(String(ev.delta ?? ""));
    // Harvest anything that looks like a model identity (top-level or nested metadata).
    const meta = ev.messageMetadata ?? ev.metadata ?? {};
    if (typeof meta.model === "string") modelHints.add(`model=${meta.model}`);
    if (typeof ev.model === "string") modelHints.add(`model=${ev.model}`);
    if (ev.type === "error") modelHints.add(`error=${JSON.stringify(ev).slice(0, 300)}`);
  }
  return { events, text: textParts.join(""), modelHints: [...modelHints] };
}

async function probe(modelKey, { jwt, raw = false, timeoutMs = 120_000, prompt }) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(ADAPTA_STREAM_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": USER_AGENT,
        Origin: ADAPTA_APP_URL,
        Referer: `${ADAPTA_APP_URL}/agentic-chat`,
      },
      body: JSON.stringify(payloadFor(modelKey, prompt)),
      signal: ac.signal,
    });
    const contentType = res.headers.get("content-type") ?? "";
    const body = await res.text();
    const parsed = parseSse(body);
    return {
      model: modelKey,
      status: res.status,
      contentType,
      ms: Date.now() - started,
      text: parsed.text.trim().slice(0, 400),
      modelHints: parsed.modelHints,
      eventTypes: [...new Set(parsed.events.map((e) => e.type))],
      raw: raw ? body.slice(0, 6000) : undefined,
    };
  } catch (err) {
    return {
      model: modelKey,
      status: "ERR",
      ms: Date.now() - started,
      text: "",
      error: err?.name === "AbortError" ? `timeout ${timeoutMs}ms` : String(err?.message ?? err),
    };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const answeredWith = (r) => r.modelHints?.find((h) => h.startsWith("model="))?.slice(6) ?? null;

const argv = process.argv.slice(2);
const raw = argv.includes("--raw");
const jsonIdx = argv.indexOf("--json");
const jsonOut = jsonIdx >= 0 ? argv[jsonIdx + 1] : null;
const delayIdx = argv.indexOf("--delay");
const delayMs = delayIdx >= 0 ? Number(argv[delayIdx + 1]) : 500;
const spaced = argv.filter(
  (_, i) =>
    (jsonIdx < 0 || (i !== jsonIdx && i !== jsonIdx + 1)) &&
    (delayIdx < 0 || (i !== delayIdx && i !== delayIdx + 1))
);
const models = spaced.filter((a) => !a.startsWith("--"));
const prompt =
  process.env.PROBE_PROMPT ??
  "Reply with exactly this two-word phrase and nothing else: blue lantern";

if (models.length === 0) {
  console.error("usage: adapta-model-probe.ts [--raw] [--json out.json] [--delay ms] MODEL_KEY...");
  process.exit(2);
}

const fs = await import("node:fs");
const save = () => {
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 2));
};

const cookie = readCookie();
let { jwt } = await mintJwt(cookie);
const results = [];
let mintedAt = Date.now();

for (const model of models) {
  // Session JWT lives ~60s; re-mint before it expires.
  if (Date.now() - mintedAt > 45_000) {
    ({ jwt } = await mintJwt(cookie));
    mintedAt = Date.now();
  }
  let r = await probe(model, { jwt, raw, prompt });
  // Rate limit: wait and retry twice, re-minting the JWT (a 429 can also be a stale JWT).
  for (let attempt = 0; attempt < 2 && r.status === 429; attempt++) {
    await sleep(6000);
    ({ jwt } = await mintJwt(cookie));
    mintedAt = Date.now();
    r = await probe(model, { jwt, raw, prompt });
  }
  results.push(r);
  const answered = answeredWith(r);
  const verdict =
    r.status !== 200 ? `HTTP ${r.status}` : answered === model ? "OK" : `SUB→${answered}`;
  console.error(
    `${String(r.model).padEnd(30)} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(6)}ms  ${verdict}` +
      (r.error ? `  (${r.error})` : "")
  );
  save();
  if (delayMs > 0) await sleep(delayMs);
}

if (jsonOut) console.error(`\nwrote ${jsonOut}`);
else console.log(JSON.stringify(results, null, 2));
