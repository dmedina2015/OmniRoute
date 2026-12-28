/**
 * Adapta image generation: the image arrives as a hosted URL inside the v2 chat
 * stream (`generatedFiles.images[].url` / `tool-output-available.result.imagePath`),
 * driven by `mandatoryTools` + `modelImageSettings` on the request.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { handleAdaptaWebImageGeneration } from "../../open-sse/handlers/imageGeneration/providers/adaptaWebImage.ts";
import {
  ADAPTA_IMAGE_MODEL_KEYS,
  ADAPTA_WEB_IMAGE_PROVIDER,
} from "../../open-sse/config/providers/registry/adapta-web/imageModels.ts";
import { getImageProvider, parseImageModel } from "../../open-sse/config/imageRegistry.ts";
import { handleImageGeneration } from "../../open-sse/handlers/imageGeneration.ts";
import { getStaticModelsForProvider } from "../../src/lib/providers/staticModels.ts";

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

const IMAGE_URL =
  "https://generated-images.adapta.one/user%40example.com/chat-1/2026-12-27T15-30-05-768Z_image.png";

function sse(events: unknown[]): Response {
  const body =
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function stubAdapta(imageEvents: unknown[], options: { firstStreamStatus?: number } = {}) {
  const streamBodies: Array<Record<string, unknown>> = [];
  let streamCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/client")) {
      return Response.json({ response: { sessions: [{ id: "session-1", status: "active" }] } });
    }
    if (url.includes("/tokens")) return Response.json({ jwt: "eyJ.test-session.jwt" });
    if (url.includes("/api/chat/stream/v2")) {
      streamCalls += 1;
      if (options.firstStreamStatus && streamCalls === 1) {
        return new Response("denied", { status: options.firstStreamStatus });
      }
      streamBodies.push(JSON.parse(String(init?.body)));
      return sse(imageEvents);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  return { streamBodies, getStreamCalls: () => streamCalls };
}

function makeDeps() {
  const logs: Array<Record<string, unknown>> = [];
  const fetched: string[] = [];
  const deps = {
    fetchRemoteImage: async (url: string) => {
      fetched.push(url);
      return { buffer: Buffer.from("fake-png"), contentType: "image/png" };
    },
    saveCallLog: async (entry: Record<string, unknown>) => {
      logs.push(entry);
    },
  };
  return { deps, logs, fetched };
}

function credentials() {
  return { apiKey: `__client=${crypto.randomUUID()}` };
}

test("registry exposes the Adapta image model and resolves it to adapta-web", () => {
  assert.equal(ADAPTA_WEB_IMAGE_PROVIDER.id, "adapta-web");
  assert.equal(ADAPTA_WEB_IMAGE_PROVIDER.format, "adapta-image");
  assert.ok(getImageProvider("adapta-web"));
  const parsed = parseImageModel("adapta-web/gpt-image-2.5-sunburst");
  assert.equal(parsed.provider, "adapta-web");
  assert.equal(parsed.model, "gpt-image-2.5-sunburst");
  const modelIds = ADAPTA_WEB_IMAGE_PROVIDER.models.map((model) => model.id);
  assert.deepEqual(modelIds.sort(), Object.keys(ADAPTA_IMAGE_MODEL_KEYS).sort());
});

test("dispatches adapta-web/gpt-image-2.5-sunburst through the image handler", async () => {
  stubAdapta([
    {
      type: "tool-output-available",
      output: { success: true, result: { imagePath: IMAGE_URL } },
    },
    { type: "finish" },
  ]);

  const result = await handleImageGeneration({
    prepareFalInput: null,
    body: { model: "adapta-web/gpt-image-2.5-sunburst", prompt: "A lighthouse" },
    credentials: { apiKey: credentials().apiKey },
    log: null,
    signal: null,
  });

  assert.equal(result.success, true);
  assert.equal(result.data.data[0].url, IMAGE_URL);
});

test("Adapta provider catalog exposes its image-generation models", () => {
  const models = getStaticModelsForProvider("adapta-web") ?? [];
  const imageModel = models.find((model) => model.id === "gpt-image-2.5-sunburst");
  assert.ok(imageModel);
  assert.equal(imageModel.apiFormat, "images-generations");
  assert.deepEqual(imageModel.supportedEndpoints, ["images"]);
  assert.ok(models.some((model) => model.id === "one-image"));
});

test("sends Adapta's image payload and returns the generated image URL", async () => {
  const events = [
    {
      type: "tool-input-available",
      toolCallId: "call_1",
      toolName: "generateImage",
      input: { prompt: "Photorealistic F1 car in a museum", ratio: "16:9", language: "Portuguese" },
    },
    {
      type: "tool-output-available",
      toolCallId: "call_1",
      output: {
        success: true,
        result: {
          id: "img-1",
          imagePath: IMAGE_URL,
          filename: "image.png",
          aspectRatio: "16:9",
        },
      },
    },
    {
      type: "message-metadata",
      messageMetadata: {
        generatedFiles: {
          images: [{ id: "img-1", url: IMAGE_URL, filename: "image.png", aspectRatio: "16:9" }],
        },
      },
    },
    { type: "finish", finishReason: "stop" },
  ];
  const stub = stubAdapta(events);
  const { deps, logs } = makeDeps();

  const result = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: {
      model: "adapta-web/gpt-image-2.5-sunburst",
      prompt: "An F1 car in a museum",
      size: "1792x1024",
    },
    credentials: credentials(),
    deps,
  });

  assert.equal(result.success, true);
  assert.equal(stub.streamBodies.length, 1);
  const sent = stub.streamBodies[0] as Record<string, unknown>;
  assert.equal(sent.isTemporaryChat, true);
  assert.deepEqual(sent.mandatoryTools, [["generateImage", "editImage"]]);
  assert.equal(sent.skipImagePromptOptimization, true);
  assert.equal(sent.deepResearchEnabled, false);
  assert.equal(sent.trigger, "submit-message");
  assert.equal(sent.modelAi, "CLAUDE_5_5_SONNET");
  assert.equal(typeof sent.chatId, "string");
  assert.equal(sent.id, sent.chatId);
  const settings = sent.modelImageSettings as Record<string, unknown>;
  assert.equal(settings.modelAi, "GPT_IMAGE_2_5_SUNBURST");
  assert.equal(settings.ratio, "16:9");
  assert.equal(settings.ratioExplicit, true);
  assert.equal(settings.style, "automatic");
  const messages = sent.messages as Array<Record<string, unknown>>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "user");
  assert.deepEqual(messages[0].parts, [{ type: "text", text: "An F1 car in a museum" }]);

  assert.equal(result.data.data.length, 1);
  assert.equal(result.data.data[0].url, IMAGE_URL);
  assert.equal(result.data.data[0].revised_prompt, "Photorealistic F1 car in a museum");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 200);
});

test("extracts the image from tool-output-available when generatedFiles is absent", async () => {
  stubAdapta([
    {
      type: "tool-output-available",
      output: { success: true, result: { imagePath: IMAGE_URL } },
    },
    { type: "finish" },
  ]);
  const { deps } = makeDeps();

  const result = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: { prompt: "A cat", aspect_ratio: "1:1" },
    credentials: credentials(),
    deps,
  });

  assert.equal(result.success, true);
  assert.equal(result.data.data[0].url, IMAGE_URL);
  assert.equal(result.data.data[0].revised_prompt, "A cat");
});

test("downloads the generated URL into b64_json when response_format asks for it", async () => {
  stubAdapta([
    {
      type: "message-metadata",
      messageMetadata: { generatedFiles: { images: [{ url: IMAGE_URL }] } },
    },
    { type: "finish" },
  ]);
  const { deps, fetched } = makeDeps();

  const result = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: { prompt: "A dog", response_format: "b64_json" },
    credentials: credentials(),
    deps,
  });

  assert.equal(result.success, true);
  assert.deepEqual(fetched, [IMAGE_URL]);
  assert.equal(result.data.data[0].b64_json, Buffer.from("fake-png").toString("base64"));
  assert.equal(result.data.data[0].url, undefined);
});

test("returns 502 when the stream carries no generated image", async () => {
  stubAdapta([
    { type: "text-delta", id: "t1", delta: "I cannot generate that." },
    { type: "finish", finishReason: "stop" },
  ]);
  const { deps } = makeDeps();

  const result = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: { prompt: "Something" },
    credentials: credentials(),
    deps,
  });

  assert.equal(result.success, false);
  assert.equal(result.status, 502);
  assert.match(result.error, /no generated image/i);
});

test("refreshes the cached session JWT once after a 401 from the stream", async () => {
  const stub = stubAdapta(
    [
      {
        type: "tool-output-available",
        output: { success: true, result: { imagePath: IMAGE_URL } },
      },
      { type: "finish" },
    ],
    { firstStreamStatus: 401 }
  );
  const { deps } = makeDeps();

  const result = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: { prompt: "Retry me" },
    credentials: credentials(),
    deps,
  });

  assert.equal(result.success, true);
  assert.equal(stub.getStreamCalls(), 2);
});

test("fails fast without credentials or with an unsupported model", async () => {
  const { deps } = makeDeps();

  const noCreds = await handleAdaptaWebImageGeneration({
    model: "gpt-image-2.5-sunburst",
    provider: "adapta-web",
    body: { prompt: "Hello" },
    credentials: {},
    deps,
  });
  assert.equal(noCreds.success, false);
  assert.equal(noCreds.status, 401);

  const badModel = await handleAdaptaWebImageGeneration({
    model: "unknown-image-model",
    provider: "adapta-web",
    body: { prompt: "Hello" },
    credentials: credentials(),
    deps,
  });
  assert.equal(badModel.success, false);
  assert.equal(badModel.status, 400);
});
