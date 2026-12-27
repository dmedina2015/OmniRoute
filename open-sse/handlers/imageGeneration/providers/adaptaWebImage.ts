/**
 * Adapta image generation — OpenAI `/v1/images/generations` backed by Adapta's
 * chat stream (v2) and its built-in `generateImage` tool.
 *
 * Adapta does not expose a dedicated image REST endpoint: a text model is primed
 * with `mandatoryTools: [["generateImage","editImage"]]` and decides to call
 * `generateImage`, while `modelImageSettings.modelAi` picks the actual image model
 * (`GPT_IMAGE_2_5_SUNBURST`, …). The generated file arrives in the SSE stream as a
 * hosted URL (`generatedFiles.images[].url` / `tool-output-available.result.imagePath`).
 *
 * The credential is the same `__client` Clerk cookie used by the chat executor; the
 * session JWT helpers are shared with `adapta-web.ts`.
 */

import {
  ADAPTA_APP_URL,
  ADAPTA_IMAGE_STREAM_URL,
  ADAPTA_USER_AGENT,
  extractClientJwt,
  getSessionJwt,
  invalidateAdaptaSession,
} from "../../../executors/adapta-web.ts";
import { resolveIsTemporaryChat } from "../../../executors/adapta-web/temporaryChat.ts";
import type { ExecutorLog, ProviderCredentials } from "../../../executors/base.ts";
import { ADAPTA_IMAGE_MODEL_KEYS } from "../../../config/providers/registry/adapta-web/imageModels.ts";
import { mapImageSize } from "../../../translator/image/sizeMapper.ts";
import { sanitizeErrorMessage } from "../../../utils/error.ts";

/** Text model that orchestrates Adapta's `generateImage` tool by default. */
export const DEFAULT_ADAPTA_IMAGE_TEXT_MODEL = "CLAUDE_5_5_SONNET";
export const ADAPTA_IMAGE_FORMAT = "adapta-image";

const RATIO_PATTERN = /^\d+:\d+$/;

/** App-side helpers injected by the image dispatcher, so this provider adds no src imports. */
export interface AdaptaImageDeps {
  fetchRemoteImage: (
    url: string,
    opts: { signal?: AbortSignal }
  ) => Promise<{ buffer: Buffer; contentType?: string | null }>;
  saveCallLog: (entry: Record<string, unknown>) => Promise<unknown>;
}

interface AdaptaImageArgs {
  model: string;
  provider: string;
  body: Record<string, unknown>;
  credentials?: ProviderCredentials | null;
  signal?: AbortSignal | null;
  log?: ExecutorLog | null;
  deps: AdaptaImageDeps;
}

interface AdaptaGeneratedImage {
  id?: string;
  url: string;
  filename?: string;
  aspectRatio?: string;
}

interface ParsedAdaptaImageStream {
  images: AdaptaGeneratedImage[];
  revisedPrompt: string | null;
  errorMessage: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function addImage(map: Map<string, AdaptaGeneratedImage>, entry: Record<string, unknown>): void {
  const url = [entry.url, entry.path, entry.imagePath].find(isHttpUrl);
  if (!url) return;
  const key = url.trim();
  if (map.has(key)) return;
  map.set(key, {
    ...(typeof entry.id === "string" && entry.id ? { id: entry.id } : {}),
    url: key,
    ...(typeof entry.filename === "string" && entry.filename ? { filename: entry.filename } : {}),
    ...(typeof entry.aspectRatio === "string" && entry.aspectRatio
      ? { aspectRatio: entry.aspectRatio }
      : {}),
  });
}

function collectGeneratedFiles(value: unknown, map: Map<string, AdaptaGeneratedImage>): void {
  const files = asRecord(value);
  const images = files?.images;
  if (!Array.isArray(images)) return;
  for (const raw of images) {
    const entry = asRecord(raw);
    if (entry) addImage(map, entry);
  }
}

function extractErrorMessage(value: Record<string, unknown>): string | null {
  for (const key of ["error", "errorText", "message"]) {
    const raw = value[key];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    const nested = asRecord(raw);
    if (typeof nested?.message === "string" && nested.message.trim()) return nested.message.trim();
  }
  return null;
}

function processAdaptaImageLine(
  line: string,
  state: {
    images: Map<string, AdaptaGeneratedImage>;
    revisedPrompt: string | null;
    errorMessage: string | null;
    done: boolean;
  }
): void {
  const trimmed = line.replace(/\r$/, "");
  if (!trimmed.startsWith("data:")) return;
  const payload = trimmed.slice(5).trim();
  if (!payload) return;
  if (payload === "[DONE]") {
    state.done = true;
    return;
  }

  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payload);
    const record = asRecord(parsed);
    if (!record) return;
    event = record;
  } catch {
    return;
  }

  // `generatedFiles` rides along on message-metadata and on the final finish event.
  const metadata = asRecord(event.messageMetadata);
  if (metadata?.generatedFiles) collectGeneratedFiles(metadata.generatedFiles, state.images);

  const type = event.type;
  if (type === "tool-input-available") {
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (toolName === "generateImage" || toolName === "editImage") {
      const input = asRecord(event.input);
      const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
      if (prompt) state.revisedPrompt = prompt;
    }
    return;
  }

  if (type === "tool-output-available") {
    const output = asRecord(event.output);
    if (!output) return;
    if (output.success === false) {
      if (!state.errorMessage) state.errorMessage = extractErrorMessage(output);
      return;
    }
    const result = asRecord(output.result);
    if (result) {
      addImage(state.images, result);
      if (result.generatedFiles) collectGeneratedFiles(result.generatedFiles, state.images);
    }
    return;
  }

  if (type === "error") {
    if (!state.errorMessage) state.errorMessage = extractErrorMessage(event);
    state.done = true;
    return;
  }

  if (type === "finish" || type === "done" || type === "end") {
    state.done = true;
  }
}

/** Drain Adapta's SSE stream and collect the generated image references. */
async function readAdaptaImageStream(
  body: ReadableStream<Uint8Array>
): Promise<ParsedAdaptaImageStream> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state = {
    images: new Map<string, AdaptaGeneratedImage>(),
    revisedPrompt: null as string | null,
    errorMessage: null as string | null,
    done: false,
  };
  let buffer = "";

  try {
    while (!state.done) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processAdaptaImageLine(line, state);
        if (state.done) break;
      }
    }
    if (buffer.trim()) processAdaptaImageLine(buffer, state);
  } finally {
    if (state.done) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  return {
    images: [...state.images.values()],
    revisedPrompt: state.revisedPrompt,
    errorMessage: state.errorMessage,
  };
}

function resolveAdaptaImageKey(model: string): string | null {
  const trimmed = model.trim();
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return ADAPTA_IMAGE_MODEL_KEYS[bare] ?? null;
}

function resolveRatio(body: Record<string, unknown>): { ratio: string; ratioExplicit: boolean } {
  const explicit = [body.aspect_ratio, body.ratio].find(
    (value): value is string => typeof value === "string" && RATIO_PATTERN.test(value.trim())
  );
  if (explicit) return { ratio: explicit.trim(), ratioExplicit: true };
  if (typeof body.size === "string" && body.size.trim()) {
    return { ratio: mapImageSize(body.size.trim()), ratioExplicit: true };
  }
  return { ratio: "1:1", ratioExplicit: false };
}

function resolveImageStyle(body: Record<string, unknown>): string {
  if (typeof body.style === "string" && body.style.trim()) return body.style.trim();
  return "automatic";
}

function resolveTextModel(
  credentials: ProviderCredentials | null | undefined,
  body: Record<string, unknown>
): string {
  const psd = asRecord(credentials?.providerSpecificData);
  const fromProvider = typeof psd?.imageTextModel === "string" ? psd.imageTextModel.trim() : "";
  if (fromProvider) return fromProvider;
  const options = asRecord(body.provider_options);
  const adapta = asRecord(options?.adapta) ?? asRecord(options?.["adapta-web"]);
  const fromBody = typeof adapta?.imageTextModel === "string" ? adapta.imageTextModel.trim() : "";
  return fromBody || DEFAULT_ADAPTA_IMAGE_TEXT_MODEL;
}

function requestedImageCount(body: Record<string, unknown>): number {
  const value = typeof body.n === "string" && body.n.trim() !== "" ? Number(body.n) : body.n;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 1;
}

export async function handleAdaptaWebImageGeneration({
  model,
  provider,
  body,
  credentials,
  signal,
  log,
  deps,
}: AdaptaImageArgs) {
  const startTime = Date.now();
  const path = "/v1/images/generations";

  const logCall = (entry: Record<string, unknown>) => {
    deps
      .saveCallLog({
        method: "POST",
        path,
        provider,
        model: `${provider}/${model}`,
        duration: Date.now() - startTime,
        ...entry,
      })
      .catch((err: unknown) => log?.warn?.("IMAGE", sanitizeErrorMessage(err)));
  };

  const fail = (status: number, message: unknown) => {
    const error = sanitizeErrorMessage(message);
    log?.error?.("IMAGE", `Adapta image: ${error}`);
    logCall({ status, error });
    return { success: false as const, status, error };
  };

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return fail(400, "Missing required field: prompt");

  const imageModelKey = resolveAdaptaImageKey(model);
  if (!imageModelKey) {
    return fail(400, `Unsupported Adapta image model: ${model}`);
  }

  const rawKey = typeof credentials?.apiKey === "string" ? credentials.apiKey : "";
  if (!rawKey.trim()) {
    return fail(
      401,
      "Missing Adapta credentials — paste your __client cookie from .clerk.agent.adapta.one"
    );
  }

  const clientJwt = extractClientJwt(rawKey);
  let sessionJwt: string;
  try {
    sessionJwt = await getSessionJwt(clientJwt, signal, log);
  } catch (err) {
    return fail(401, `Adapta auth failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const chatId = crypto.randomUUID();
  const { ratio, ratioExplicit } = resolveRatio(body);
  const requestPayload = {
    chatId,
    isTemporaryChat: resolveIsTemporaryChat(body),
    mandatoryTools: [["generateImage", "editImage"]],
    deepResearchEnabled: false,
    skipImagePromptOptimization: true,
    modelImageSettings: {
      modelAi: imageModelKey,
      ratio,
      ratioExplicit,
      style: resolveImageStyle(body),
    },
    modelAi: resolveTextModel(credentials, body),
    id: chatId,
    trigger: "submit-message",
    messages: [
      {
        id: crypto.randomUUID(),
        parts: [{ type: "text" as const, text: prompt }],
        role: "user" as const,
      },
    ],
  };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${sessionJwt}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": ADAPTA_USER_AGENT,
    Origin: ADAPTA_APP_URL,
    Referer: `${ADAPTA_APP_URL}/agentic-chat`,
  };

  const sendRequest = () =>
    fetch(ADAPTA_IMAGE_STREAM_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(requestPayload),
      signal: signal ?? undefined,
    });

  let resp: Response;
  try {
    resp = await sendRequest();
    // A cached session JWT can expire mid-conversation: refresh once before failing.
    if (resp.status === 401 || resp.status === 403) {
      await resp.body?.cancel().catch(() => undefined);
      invalidateAdaptaSession(clientJwt);
      const freshJwt = await getSessionJwt(clientJwt, signal, log);
      headers.Authorization = `Bearer ${freshJwt}`;
      resp = await sendRequest();
    }
  } catch (err) {
    return fail(502, err instanceof Error ? err.message : String(err));
  }

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    let message: string;
    if (resp.status === 401 || resp.status === 403) {
      message =
        "Adapta session expired or invalid — re-paste your __client cookie from .clerk.agent.adapta.one";
    } else if (resp.status === 429) {
      message = "Adapta rate limited — wait and retry";
    } else {
      message = `Adapta error HTTP ${resp.status}`;
    }
    if (resp.status === 401 || resp.status === 403) invalidateAdaptaSession(clientJwt);
    return fail(resp.status >= 400 && resp.status < 500 ? resp.status : 502, message);
  }
  if (!resp.body) return fail(502, "Adapta returned an empty stream");

  let parsed: ParsedAdaptaImageStream;
  try {
    parsed = await readAdaptaImageStream(resp.body);
  } catch (err) {
    return fail(
      signal?.aborted ? 499 : 502,
      signal?.aborted
        ? "Adapta image generation aborted by client"
        : err instanceof Error
          ? err.message
          : String(err)
    );
  }

  const count = requestedImageCount(body);
  const found = parsed.images.slice(0, count);
  if (found.length === 0) {
    return fail(502, parsed.errorMessage || "Adapta returned no generated image");
  }

  const wantB64 = body.response_format === "b64_json";
  const images: Array<Record<string, string>> = [];
  try {
    for (const image of found) {
      const revisedPrompt = parsed.revisedPrompt || prompt;
      if (wantB64) {
        const remote = await deps.fetchRemoteImage(image.url, { signal: signal ?? undefined });
        images.push({
          b64_json: remote.buffer.toString("base64"),
          revised_prompt: revisedPrompt,
        });
      } else {
        images.push({ url: image.url, revised_prompt: revisedPrompt });
      }
    }
  } catch (err) {
    return fail(502, err instanceof Error ? err.message : String(err));
  }

  logCall({
    status: 200,
    requestBody: {
      model,
      n: count,
      size: typeof body.size === "string" ? body.size : undefined,
      response_format: wantB64 ? "b64_json" : "url",
    },
    responseBody: { images_count: images.length },
  });

  log?.info?.(
    "ADAPTA-WEB",
    `Image generated model=${model} imageModel=${imageModelKey} count=${images.length}`
  );

  return {
    success: true as const,
    data: {
      created: Math.floor(Date.now() / 1000),
      data: images,
    },
  };
}
