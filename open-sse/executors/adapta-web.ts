import { BaseExecutor, type ExecuteInput } from "./base.ts";
import { buildAdaptaToolContract, buildAdaptaToolReminder } from "./adapta-web/contract.ts";
import { buildAdaptaToolAwareResult } from "./adapta-web/parse.ts";
import { resolveIsTemporaryChat } from "./adapta-web/temporaryChat.ts";
import { isAdaptaPromise, isAdaptaRefusal } from "./adapta-web/refusals.ts";
import { ADAPTA_MAX_TOOL_RETRIES, buildCorrectiveNudge } from "./adapta-web/retry.ts";
import { resolveModelKey } from "./adapta-web/modelKeys.ts";
import { buildAdaptaMessages } from "./adapta-web/messages.ts";
import { AdaptaImageError, deleteAdaptaFiles, uploadAdaptaImages } from "./adapta-web/media.ts";
import {
  ADAPTA_APP_URL,
  ADAPTA_CLERK_URL,
  ADAPTA_IMAGE_STREAM_URL,
  ADAPTA_STREAM_URL,
  ADAPTA_USER_AGENT,
} from "./adapta-web/constants.ts";
import type { OpenAIMessage } from "./adapta-web/types.ts";
import { buildErrorBody, sanitizeErrorMessage } from "../utils/error.ts";
import { buildToolModeResponse } from "./chatgptWebTools.ts";

export { ADAPTA_APP_URL, ADAPTA_IMAGE_STREAM_URL, ADAPTA_USER_AGENT };
const ADAPTA_PUBLIC_STREAM_ERROR = `\n\n[Erro: ${sanitizeErrorMessage("Adapta upstream error")}]`;

/**
 * Opt-in capture of what Adapta actually answers.
 *
 * A 401 is currently reduced to "Adapta error HTTP 401", which hides the cause: the
 * Clerk client call can answer 200 with an empty `sessions` array (dead cookie) or the
 * chat endpoint can reject a session JWT. Set OMNIROUTE_ADAPTA_DEBUG_UPSTREAM=1 to log
 * the upstream status and body (truncated and redacted) — never in the client response.
 */
function upstreamDebugEnabled(): boolean {
  return process.env.OMNIROUTE_ADAPTA_DEBUG_UPSTREAM === "1";
}

/** Strip cookies and JWT-looking tokens from upstream text before logging it. */
export function redactUpstreamText(text: string): string {
  return text
    .replace(/__client=[^;\s"']+/g, "__client=<redacted>")
    .replace(/eyJ[A-Za-z0-9._-]{20,}/g, "<jwt-redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, "Bearer <redacted>");
}

// Default model key in Adapta's catalog (auto-select).
export { MODEL_KEY_MAP } from "./adapta-web/modelKeys.ts";

// ── In-memory session cache ───────────────────────────────────────────────────

interface CachedSession {
  sessionId: string;
  jwt: string;
  jwtExpiresAt: number; // unix ms
}

const SESSION_CACHE_MAX = 100;

function evictOldest(cache: Map<string, CachedSession>): void {
  if (cache.size >= SESSION_CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
}

// Keyed by the first 32 chars of the stored __client JWT
const sessionCache = new Map<string, CachedSession>();

function cacheKey(clientJwt: string): string {
  return clientJwt.slice(0, 32);
}

/** Drop a cached session JWT so the next call re-authenticates through Clerk. */
export function invalidateAdaptaSession(clientJwt: string): void {
  sessionCache.delete(cacheKey(clientJwt));
}

function cachedJwt(clientJwt: string): string | null {
  const entry = sessionCache.get(cacheKey(clientJwt));
  if (!entry) return null;
  // Keep a 30-second buffer before expiry
  if (Date.now() >= entry.jwtExpiresAt - 30_000) {
    sessionCache.delete(cacheKey(clientJwt));
    return null;
  }
  return entry.jwt;
}

function storeSession(clientJwt: string, sessionId: string, jwt: string, expMs: number): void {
  evictOldest(sessionCache);
  sessionCache.set(cacheKey(clientJwt), { sessionId, jwt, jwtExpiresAt: expMs });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function extractClientJwt(rawApiKey: string): string {
  // Users may paste the full "name=value" form or just the JWT value
  const trimmed = rawApiKey.trim();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx > 0 && !trimmed.startsWith("eyJ")) {
    return trimmed.slice(eqIdx + 1).trim();
  }
  return trimmed;
}

/** Decode the exp claim from a JWT without verifying signature. */
function jwtExpMs(jwt: string): number {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return 0;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(b64));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function makeErrorResponse(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: "upstream_error", code: `HTTP_${status}` } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

// ── Clerk auth flow ───────────────────────────────────────────────────────────

/** Step 1: GET /v1/client → returns active session ID. */
async function getSessionId(
  clientJwt: string,
  signal?: AbortSignal | null,
  log?: ExecuteInput["log"]
): Promise<string> {
  const resp = await fetch(`${ADAPTA_CLERK_URL}/v1/client`, {
    headers: {
      Cookie: `__client=${clientJwt}`,
      "User-Agent": ADAPTA_USER_AGENT,
      Origin: ADAPTA_APP_URL,
    },
    signal: signal ?? undefined,
  });

  if (!resp.ok) {
    await logUpstreamFailure(log, "clerk:/v1/client", resp);
    throw new Error(`Clerk /v1/client returned HTTP ${resp.status} — check your __client cookie`);
  }

  if (upstreamDebugEnabled()) {
    const preview = redactUpstreamText(await resp.clone().text()).slice(0, 400);
    log?.warn?.("ADAPTA-DEBUG", `clerk:/v1/client → ${preview}`);
  }

  const body = await resp.json();
  const sessions: Array<{ id: string; status: string }> = body?.response?.sessions ?? [];
  const active = sessions.find((s) => s.status === "active");
  if (!active?.id) {
    throw new Error(
      "No active Clerk session found — your __client cookie may be expired or invalid"
    );
  }

  log?.info?.("ADAPTA-WEB", `Got session ID: ${active.id}`);
  return active.id;
}

/** Step 2: POST /v1/client/sessions/{id}/tokens → fresh short-lived JWT. */
async function refreshSessionJwt(
  clientJwt: string,
  sessionId: string,
  signal?: AbortSignal | null,
  log?: ExecuteInput["log"]
): Promise<string> {
  const resp = await fetch(`${ADAPTA_CLERK_URL}/v1/client/sessions/${sessionId}/tokens`, {
    method: "POST",
    headers: {
      Cookie: `__client=${clientJwt}`,
      "Content-Type": "application/json",
      "User-Agent": ADAPTA_USER_AGENT,
      Origin: ADAPTA_APP_URL,
    },
    signal: signal ?? undefined,
  });

  if (!resp.ok) {
    await logUpstreamFailure(log, "clerk:/tokens", resp);
    throw new Error(`Clerk token refresh returned HTTP ${resp.status}`);
  }

  const body = await resp.json();
  const jwt = body?.jwt;
  if (typeof jwt !== "string" || !jwt.startsWith("eyJ")) {
    throw new Error("Clerk token refresh did not return a valid JWT");
  }

  log?.info?.("ADAPTA-WEB", `Got fresh session JWT (${jwt.length} chars)`);
  return jwt;
}

/** Returns a valid (non-expired) session JWT, refreshing if necessary. */
export async function getSessionJwt(
  clientJwt: string,
  signal?: AbortSignal | null,
  log?: ExecuteInput["log"]
): Promise<string> {
  const cached = cachedJwt(clientJwt);
  if (cached) {
    log?.info?.("ADAPTA-WEB", "Using cached session JWT");
    return cached;
  }

  const sessionId = await getSessionId(clientJwt, signal, log);
  const jwt = await refreshSessionJwt(clientJwt, sessionId, signal, log);
  storeSession(clientJwt, sessionId, jwt, jwtExpMs(jwt) || Date.now() + 55_000);
  return jwt;
}

// ── Request/response translation ──────────────────────────────────────────────

export { buildAdaptaMessages } from "./adapta-web/messages.ts";

// ── SSE transform: Adapta → OpenAI ───────────────────────────────────────────

function transformStream(
  adaptaStream: ReadableStream,
  model: string,
  onFinished?: () => Promise<void>
): ReadableStream {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = `chatcmpl-adp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  let roleEmitted = false;
  let closed = false;
  let cleanupStarted = false;
  const reader = adaptaStream.getReader();

  const runCleanup = async () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    if (onFinished) await onFinished();
  };

  return new ReadableStream({
    async start(controller) {
      let buffer = "";

      const emit = (obj: object) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));

      const chunk = (delta: object, finish?: string) =>
        emit({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish ?? null }],
        });

      const ensureRole = () => {
        if (!roleEmitted) {
          roleEmitted = true;
          chunk({ role: "assistant", content: "" });
        }
      };

      const finalize = async () => {
        if (closed) return;
        closed = true;
        try {
          ensureRole();
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch {
          // Client cancelled the stream before we could emit the terminal chunk.
        }
        await runCleanup();
        try {
          controller.close();
        } catch {
          // Already cancelled/closed.
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (!payload) continue;

            let event: Record<string, unknown>;
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }

            const type = event.type as string;

            if (type === "text-delta") {
              const delta = event.delta as string;
              // Suppress the "quick-response" loading placeholder
              if (event.id === "quick-response") continue;
              if (typeof delta === "string" && delta.length > 0) {
                ensureRole();
                chunk({ content: delta });
              }
            } else if (type === "text-end") {
              if (event.id === "quick-response") continue;
              // Real text ended — stream will send more events or close
            } else if (type === "error") {
              ensureRole();
              // Keep upstream diagnostics private: the transformed SSE is a public HTTP 200 body.
              chunk({ content: ADAPTA_PUBLIC_STREAM_ERROR });
              await finalize();
              return;
            } else if (type === "done" || type === "end" || type === "finish") {
              await finalize();
              return;
            }
          }
        }
      } catch {
        // Stream aborted or network error — emit what we have
      }

      await finalize();
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // Upstream already closed.
      }
      await runCleanup();
    },
  });
}

// ── Executor ──────────────────────────────────────────────────────────────────

/** Last tool result in the history that reports a failure, if any. */
function lastToolError(messages: OpenAIMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "tool") continue;
    const text =
      typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return /error|traceback|exit code [1-9]|not exist|invalid|denied/i.test(text)
      ? text.slice(0, 400)
      : null;
  }
  return null;
}

/**
 * Attach Adapta's tool protocol to the request.
 *
 * The contract goes in as a trailing system message: `buildAdaptaMessages()` keeps
 * trailing system content as the LAST turn, which is where the model actually reads it
 * (glued to the first turn it loses against a large client prompt). The reminder goes
 * on the current user turn because web-UI models weigh that turn far more heavily.
 */
function applyAdaptaToolContract(
  messages: OpenAIMessage[],
  requestedTools: unknown
): OpenAIMessage[] {
  const contract = buildAdaptaToolContract(requestedTools);
  if (!contract) return messages;

  const effective = [...messages];
  const reminder = buildAdaptaToolReminder(contract);
  for (let i = effective.length - 1; i >= 0; i--) {
    const msg = effective[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string") {
      effective[i] = { ...msg, content: msg.content + reminder };
    } else if (Array.isArray(msg.content)) {
      effective[i] = {
        ...msg,
        content: [...(msg.content as unknown[]), { type: "text", text: reminder }],
      };
    }
    break;
  }
  effective.push({ role: "system", content: contract });
  return effective;
}

/** Drain an Adapta SSE body down to its concatenated text. */
/**
 * Collect the reply text, plus a capped copy of the raw SSE for diagnostics.
 *
 * When a retry comes back with no text the only useful evidence is what the upstream
 * actually sent (a stream of `quick-response` deltas, a lone finish event, an error
 * frame). Keeping a short raw sample turns the next occurrence into a diagnosis instead
 * of another guess.
 */
async function readCollectedReply(body: ReadableStream): Promise<{ text: string; raw: string }> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buf = "";
  let text = "";
  let raw = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (raw.length < 2000) raw += chunk;
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        try {
          const ev = JSON.parse(line.slice(6));
          if (ev.type === "text-delta" && ev.id !== "quick-response") {
            text += String(ev.delta ?? "");
          }
        } catch {
          // skip malformed event
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { text, raw };
}

/** Log the upstream status/body when the opt-in debug flag is on (never to the client). */
async function logUpstreamFailure(
  log: ExecuteInput["log"] | undefined,
  label: string,
  response: Response
): Promise<void> {
  if (!upstreamDebugEnabled()) return;
  try {
    const body = redactUpstreamText(await response.clone().text()).slice(0, 800);
    const type = response.headers.get("content-type") ?? "?";
    log?.warn?.("ADAPTA-DEBUG", `${label} → HTTP ${response.status} (${type}) ${body}`);
  } catch {
    log?.warn?.("ADAPTA-DEBUG", `${label} → HTTP ${response.status} (body unreadable)`);
  }
}

export class AdaptaWebExecutor extends BaseExecutor {
  constructor() {
    super("adapta-web", { baseUrl: ADAPTA_STREAM_URL });
  }

  async testConnection(
    credentials: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<boolean> {
    try {
      const rawKey = String((credentials as Record<string, unknown>)?.apiKey ?? "");
      if (!rawKey) return false;
      const clientJwt = extractClientJwt(rawKey);
      const sessionId = await getSessionId(clientJwt, signal);
      return !!sessionId;
    } catch {
      return false;
    }
  }

  async execute({ model, body, stream, credentials, signal, log }: ExecuteInput) {
    const bodyObj = (body ?? {}) as Record<string, unknown>;
    const messages = (Array.isArray(bodyObj.messages) ? bodyObj.messages : []) as OpenAIMessage[];
    const requestedTools = bodyObj.tools;
    const hasTools = Array.isArray(requestedTools) && requestedTools.length > 0;
    const effectiveMessages = hasTools
      ? applyAdaptaToolContract(messages, requestedTools)
      : messages;

    // 1. Extract and validate credentials
    const rawKey = String((credentials as Record<string, unknown>)?.apiKey ?? "");
    if (!rawKey) {
      return {
        response: makeErrorResponse(
          401,
          "Missing Adapta credentials — paste your __client cookie from .clerk.agent.adapta.one"
        ),
        url: ADAPTA_STREAM_URL,
        headers: {},
        transformedBody: body,
      };
    }
    const clientJwt = extractClientJwt(rawKey);

    let sessionJwt: string;
    try {
      log?.info?.("ADAPTA-WEB", "Obtaining session JWT via Clerk...");
      sessionJwt = await getSessionJwt(clientJwt, signal, log);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.warn?.("ADAPTA-WEB", `Auth failed: ${msg}`);
      return {
        response: makeErrorResponse(401, `Adapta auth failed: ${sanitizeErrorMessage(msg)}`),
        url: ADAPTA_STREAM_URL,
        headers: {},
        transformedBody: body,
      };
    }

    // 2. Upload attached images so Adapta's analyzeImages tool can read them.
    let uploadedImages: Awaited<ReturnType<typeof uploadAdaptaImages>>;
    try {
      uploadedImages = await uploadAdaptaImages({
        messages: effectiveMessages,
        sessionJwt,
        refreshSessionJwt: async () => {
          invalidateAdaptaSession(clientJwt);
          return getSessionJwt(clientJwt, signal, log);
        },
        signal,
        log,
      });
    } catch (err) {
      const status = err instanceof AdaptaImageError ? err.status : 502;
      const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
      log?.warn?.("ADAPTA-WEB", `Image upload failed: ${message}`);
      return {
        response: makeErrorResponse(status, message),
        url: ADAPTA_STREAM_URL,
        headers: {},
        transformedBody: body,
      };
    }
    sessionJwt = uploadedImages.sessionJwt;
    const cleanupUploadedImages = () =>
      deleteAdaptaFiles({
        paths: uploadedImages.uploadedPaths,
        sessionJwt,
        refreshSessionJwt: async () => {
          invalidateAdaptaSession(clientJwt);
          return getSessionJwt(clientJwt, null, log);
        },
        log,
      });
    let cleanupHandedOff = false;

    try {
      // 3. Build Adapta request body
      const modelKey = resolveModelKey(model);
      const chatId = crypto.randomUUID();
      const adaptaMessages = buildAdaptaMessages(effectiveMessages, chatId, {
        toolCallFormat: hasTools ? "bash" : "tool-json",
        uploadedImages: uploadedImages.filesByRef,
      });

      if (adaptaMessages.length === 0) {
        return {
          response: makeErrorResponse(400, "No messages provided"),
          url: ADAPTA_STREAM_URL,
          headers: {},
          transformedBody: body,
        };
      }

      const requestPayload = {
        chatId,
        id: chatId,
        isTemporaryChat: resolveIsTemporaryChat(bodyObj),
        mandatoryTools: [],
        skipImagePromptOptimization: true,
        modelAi: modelKey,
        trigger: "submit-message",
        messages: adaptaMessages,
      };

      const headers: Record<string, string> = {
        Authorization: `Bearer ${sessionJwt}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": ADAPTA_USER_AGENT,
        Origin: ADAPTA_APP_URL,
        Referer: `${ADAPTA_APP_URL}/agentic-chat`,
      };

      log?.info?.(
        "ADAPTA-WEB",
        `POST ${ADAPTA_STREAM_URL} | model=${model} modelAi=${modelKey} msgs=${adaptaMessages.length}`
      );

      // 3. Fire request. A corrective retry carries the correction: re-sending the
      // identical payload reproduces the identical refusal or promise.
      const fireRequest = async (nudge?: string): Promise<Response> => {
        let messages = requestPayload.messages;
        if (nudge) {
          // Fold the nudge into the LAST user turn instead of appending a second one.
          // The trailing block is already a user turn (Adapta has no system role), so
          // appending another produced two consecutive user turns — and the live log
          // showed the model answering that shape with a completely empty stream.
          const last = messages[messages.length - 1];
          if (last && last.role === "user") {
            messages = [
              ...messages.slice(0, -1),
              { ...last, parts: [...last.parts, { type: "text" as const, text: nudge }] },
            ];
          } else {
            messages = [
              ...messages,
              {
                id: crypto.randomUUID(),
                role: "user" as const,
                parts: [{ type: "text" as const, text: nudge }],
              },
            ];
          }
        }
        return fetch(ADAPTA_STREAM_URL, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...requestPayload, messages }),
          signal: signal ?? undefined,
        });
      };

      let resp = await fireRequest();

      // A 401/403 here is usually a STALE CACHED session JWT, not a dead cookie: the next
      // request re-authenticates through Clerk and works, which is why the failure looked
      // intermittent and healed itself. Renew once and repeat before bothering the client.
      if (resp.status === 401 || resp.status === 403) {
        log?.warn?.(
          "ADAPTA-WEB",
          `Session JWT rejected (HTTP ${resp.status}) — refreshing and retrying once`
        );
        sessionCache.delete(cacheKey(clientJwt));
        try {
          const freshJwt = await getSessionJwt(clientJwt, signal, log);
          headers.Authorization = `Bearer ${freshJwt}`;
          await logUpstreamFailure(log, "adapta:/api/chat/stream/v1 (rejected JWT)", resp);
          resp = await fireRequest();
        } catch (retryError) {
          log?.warn?.(
            "ADAPTA-WEB",
            `Session refresh failed: ${sanitizeErrorMessage(retryError instanceof Error ? retryError.message : String(retryError))}`
          );
        }
      }

      if (!resp.ok) {
        let errMsg = `Adapta error HTTP ${resp.status}`;
        if (resp.status === 401 || resp.status === 403) {
          errMsg =
            "Adapta session expired or invalid — re-paste your __client cookie from .clerk.agent.adapta.one";
          // Evict cached JWT so next request re-authenticates
          sessionCache.delete(cacheKey(clientJwt));
        } else if (resp.status === 429) {
          errMsg = "Adapta rate limited — wait and retry";
        } else if (resp.status === 401 || resp.status === 403) {
          errMsg =
            "Adapta rejected the session (HTTP " +
            resp.status +
            ") — re-paste your __client cookie from .clerk.agent.adapta.one";
        }
        await logUpstreamFailure(log, "adapta:/api/chat/stream/v1", resp);
        log?.warn?.("ADAPTA-WEB", errMsg);
        return {
          response: makeErrorResponse(resp.status, errMsg),
          url: ADAPTA_STREAM_URL,
          headers,
          transformedBody: requestPayload,
        };
      }

      // 4. Stream or collect.
      // Streaming is only safe when the request carries no tools: with tools the reply
      // may be a tool envelope that must be parsed before it reaches the client (see the
      // hasTools branch below).
      if (!hasTools && stream !== false) {
        cleanupHandedOff = true;
        return {
          response: new Response(transformStream(resp.body!, model, cleanupUploadedImages), {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            },
          }),
          url: ADAPTA_STREAM_URL,
          headers,
          transformedBody: requestPayload,
        };
      }

      // Non-streaming: collect all text-delta events
      const decoder = new TextDecoder();
      const reader = resp.body!.getReader();
      let buf = "";
      let fullText = "";
      let upstreamErrorMessage: string | null = null;

      try {
        readLoop: while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const ev = JSON.parse(line.slice(6));
              if (ev.type === "text-delta" && ev.id !== "quick-response") {
                fullText += String(ev.delta ?? "");
              } else if (ev.type === "error") {
                upstreamErrorMessage = "Adapta upstream error";
                break readLoop;
              }
            } catch {
              // skip
            }
          }
        }
      } finally {
        if (upstreamErrorMessage) {
          void reader.cancel("Adapta upstream SSE error").catch(() => undefined);
        }
        reader.releaseLock();
      }

      if (upstreamErrorMessage) {
        return {
          response: new Response(JSON.stringify(buildErrorBody(502, upstreamErrorMessage)), {
            status: 502,
            headers: { "Content-Type": "application/json" },
          }),
          url: ADAPTA_STREAM_URL,
          headers,
          transformedBody: requestPayload,
        };
      }

      if (hasTools) {
        // Bounded retry: a tool-aware call fails with a plain refusal or a promise far
        // more often than a native tool-calling API would, and both end the turn with no
        // action. Retry with a correction until the reply is something to parse.
        let attempts = 0;
        let lastRawStream = "";
        let exhausted = false;
        while (true) {
          const refused = isAdaptaRefusal(fullText);
          const promisedOnly = !refused && isAdaptaPromise(fullText);
          // An empty upstream reply is the same class of failure: the client would get an
          // assistant message with no content and no tool call, which reads as "nothing
          // happened" (reported live after a code-review turn).
          const empty = !refused && !promisedOnly && fullText.trim().length === 0;
          if (!refused && !promisedOnly && !empty) break;

          if (attempts >= ADAPTA_MAX_TOOL_RETRIES) {
            exhausted = true;
            break;
          }

          attempts += 1;
          log?.warn?.(
            "ADAPTA-WEB",
            empty
              ? `Tool-aware reply was empty (attempt ${attempts}/${ADAPTA_MAX_TOOL_RETRIES}) — retrying with a corrective nudge`
              : promisedOnly
                ? `Tool-aware reply was a promise with no command (attempt ${attempts}/${ADAPTA_MAX_TOOL_RETRIES}) — retrying with a corrective nudge`
                : `Tool-aware reply refused (attempt ${attempts}/${ADAPTA_MAX_TOOL_RETRIES}) — retrying with a corrective nudge`
          );

          // A generation can take longer than a Clerk session JWT lives (>60s), so reusing
          // the header from the first attempt sent an expired token and Adapta answered a
          // legitimate 401. Re-mint before every retry.
          try {
            const freshJwt = await getSessionJwt(clientJwt, signal, log);
            headers.Authorization = `Bearer ${freshJwt}`;
          } catch (refreshError) {
            log?.warn?.(
              "ADAPTA-WEB",
              `Could not refresh the session before retry: ${sanitizeErrorMessage(
                refreshError instanceof Error ? refreshError.message : String(refreshError)
              )}`
            );
          }

          const retryResp = await fireRequest(
            buildCorrectiveNudge(empty ? "empty" : promisedOnly ? "promise" : "refusal", {
              lastToolError: lastToolError(effectiveMessages),
            })
          );
          if (!retryResp.ok) {
            return {
              response: makeErrorResponse(
                retryResp.status,
                `Adapta error HTTP ${retryResp.status}`
              ),
              url: ADAPTA_STREAM_URL,
              headers,
              transformedBody: requestPayload,
            };
          }

          const { text: retryText, raw } = await readCollectedReply(retryResp.body!);
          if (!retryText.trim()) {
            // Keeping the previous reply here returned the REFUSAL to the client as if it
            // were the answer (live: "a ferramenta de shell foi desabilitada no turno"
            // followed by a patch the model asked the user to apply). A refusal is not a
            // usable fallback — spend another attempt instead.
            lastRawStream = raw;
            log?.warn?.(
              "ADAPTA-WEB",
              `Retry ${attempts}/${ADAPTA_MAX_TOOL_RETRIES} returned no text` +
                (raw.trim() ? ` — upstream sent: ${raw.replace(/\s+/g, " ").slice(0, 300)}` : "")
            );
            continue;
          }
          fullText = retryText;
        }

        // Every attempt still refused, promised or came back empty. Returning that text as
        // a normal answer is worse than an honest error: it tells the agent the tools are
        // gone and hands the work back to the user, poisoning the rest of the session.
        if (exhausted || fullText.trim().length === 0) {
          const reason = fullText.trim().length === 0 ? "empty reply" : "declined to use the tools";
          log?.warn?.(
            "ADAPTA-WEB",
            `Adapta ${reason} after ${attempts}/${ADAPTA_MAX_TOOL_RETRIES} corrective retries — reporting 502` +
              (lastRawStream.trim()
                ? ""
                : ` (last reply: ${fullText.replace(/\s+/g, " ").slice(0, 240)})`)
          );
          return {
            response: new Response(
              JSON.stringify(
                buildErrorBody(
                  502,
                  fullText.trim().length === 0
                    ? "Adapta returned an empty reply"
                    : "Adapta declined to use the client tools after corrective retries"
                )
              ),
              { status: 502, headers: { "Content-Type": "application/json" } }
            ),
            url: ADAPTA_STREAM_URL,
            headers,
            transformedBody: requestPayload,
          };
        }

        // Every retry came back empty: surface an honest error instead of a 200 with no
        // content, which clients render as a silent "completed".
        if (fullText.trim().length === 0) {
          log?.warn?.("ADAPTA-WEB", "Adapta returned no text after retries — reporting 502");
          return {
            response: new Response(
              JSON.stringify(buildErrorBody(502, "Adapta returned an empty reply")),
              { status: 502, headers: { "Content-Type": "application/json" } }
            ),
            url: ADAPTA_STREAM_URL,
            headers,
            transformedBody: requestPayload,
          };
        }

        const { content, toolCalls, finishReason } = buildAdaptaToolAwareResult(
          fullText,
          requestedTools,
          "adp"
        );

        // Buffer, parse, then replay. Adapta has no native tool calling: a tool-aware
        // reply is a literal envelope inside the text. Streaming it straight through
        // (what the tools-free path does) leaks the envelope to the client as visible
        // assistant prose with finish_reason "stop" — it never becomes `tool_calls`, so
        // the client sees a narration that executed nothing. Streaming clients get the
        // parsed completion replayed as a terminal SSE event instead.
        const bufferedJson = new Response(
          JSON.stringify({
            id: `chatcmpl-adp-${Date.now()}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: toolCalls ? null : content,
                  ...(toolCalls ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls ? finishReason : "stop",
              },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );

        return {
          response: await buildToolModeResponse(bufferedJson, requestedTools, stream !== false, {
            cid: `chatcmpl-adp-${Date.now()}`,
            created: Math.floor(Date.now() / 1000),
            model,
            idSeed: "adp",
          }),
          url: ADAPTA_STREAM_URL,
          headers,
          transformedBody: requestPayload,
        };
      }

      return {
        response: new Response(
          JSON.stringify({
            id: `chatcmpl-adp-${Date.now()}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: fullText },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        url: ADAPTA_STREAM_URL,
        headers,
        transformedBody: requestPayload,
      };
    } finally {
      if (!cleanupHandedOff) await cleanupUploadedImages();
    }
  }
}
