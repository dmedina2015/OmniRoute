/**
 * Adapta image input: OpenAI image parts are downloaded/decoded, uploaded to Adapta's
 * file service, attached as `file` parts with the returned signed URL / storage path,
 * and deleted again after the upstream analysis stream finishes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { AdaptaWebExecutor } = await import("../../open-sse/executors/adapta-web.ts");
const { isTextOnlyChatTransport } = await import("../../src/shared/constants/visionModels.ts");

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

const SHAPES_PNG = readFileSync(
  new URL("../fixtures/deepseek-web/vision-shapes.png", import.meta.url)
);
const ONE_PX_PNG = readFileSync(new URL("../fixtures/fal/realtime-1px.png", import.meta.url));

const DATA_URL = `data:image/png;base64,${SHAPES_PNG.toString("base64")}`;
const DATA_URL_2 = `data:image/png;base64,${ONE_PX_PNG.toString("base64")}`;

const SIGNED_URL =
  "https://adapta-one-prod.s3.sa-east-1.amazonaws.com/user%40example.com/png/adapt-test.png?X-Amz-Signature=x";
const STORAGE_PATH = "user@example.com/png/adapt-test.png";

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function uploadOk(fileName = "adapt-test.png", storagePath = STORAGE_PATH) {
  return Response.json({
    success: true,
    data: {
      files: [
        {
          fileName,
          fileType: "png",
          fileSizeInBytes: SHAPES_PNG.length,
          signedUrl: SIGNED_URL,
          fileMimeType: "image/png",
          createdAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
          filePathOnStorage: storagePath,
        },
      ],
      currentStorage: 2048,
    },
    details: { message: "uploaded" },
  });
}

async function bodyText(init?: RequestInit): Promise<string> {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8");
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
  }
  return "";
}

interface StubOptions {
  streamEvents?: unknown[];
  uploadResponses?: Array<Response | ((body: string) => Response)>;
  chatErrorStatus?: number;
}

function stubAdapta(options: StubOptions = {}) {
  const calls: Array<{
    kind: string;
    url: string;
    method: string;
    headers: Headers;
    body: string;
  }> = [];
  let uploadIndex = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    if (url.endsWith("/v1/client")) {
      return Response.json({ response: { sessions: [{ id: "session-1", status: "active" }] } });
    }
    if (url.includes("/tokens")) return Response.json({ jwt: "eyJ.test-session.jwt" });

    if (url.includes("/api/file/upload")) {
      const body = await bodyText(init);
      calls.push({ kind: "upload", url, method, headers, body });
      const configured = options.uploadResponses?.[uploadIndex++] ?? uploadOk();
      return typeof configured === "function" ? configured(body) : configured.clone();
    }

    if (url.endsWith("/api/files/delete/v1")) {
      const body = await bodyText(init);
      calls.push({ kind: "delete", url, method, headers, body });
      return Response.json({
        success: true,
        data: { success: { success: ["ok"], fail: [] } },
      });
    }

    if (url.includes("/api/chat/stream/v1")) {
      const body = await bodyText(init);
      calls.push({ kind: "chat", url, method, headers, body });
      if (options.chatErrorStatus) {
        return new Response(JSON.stringify({ error: "upstream down" }), {
          status: options.chatErrorStatus,
          headers: { "Content-Type": "application/json" },
        });
      }
      return sse(
        options.streamEvents ?? [
          { type: "text-delta", id: "text-0", delta: "Vejo as formas." },
          { type: "finish", finishReason: "stop" },
        ]
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  return { calls };
}

async function executeWithImage(options: {
  stream?: boolean;
  dataUrls?: string[];
  stub?: StubOptions;
}) {
  const stub = stubAdapta(options.stub);
  const content = [
    ...(options.dataUrls ?? [DATA_URL]).map((url) => ({
      type: "image_url",
      image_url: { url },
    })),
    { type: "text", text: "Descreva exatamente a imagem." },
  ];
  const { response } = await new AdaptaWebExecutor().execute({
    model: "adapta-claude-5-5-sonnet",
    body: { messages: [{ role: "user", content }] },
    stream: options.stream ?? true,
    credentials: { apiKey: "__client=image-input-cookie" },
    signal: null,
  });
  await response.text();
  return { response, calls: stub.calls };
}

test("Adapta is no longer marked as a text-only transport", () => {
  assert.equal(isTextOnlyChatTransport("adapta-web/adapta-minimax-m3"), false);
  assert.equal(isTextOnlyChatTransport("adapta-gemini-3-8-flash"), false);
});

test("uploads images, sends file parts, and deletes the uploaded file after the stream", async () => {
  const { calls } = await executeWithImage({ stream: true });
  const order = calls.map((call) => call.kind);
  assert.deepEqual(order, ["upload", "chat", "delete"]);

  const upload = calls.find((call) => call.kind === "upload")!;
  assert.equal(upload.method, "POST");
  assert.match(upload.headers.get("authorization") ?? "", /^Bearer /);
  assert.match(upload.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/);
  assert.match(upload.body, /name="file"/);
  assert.match(upload.body, /name="sharingPermissions"/);

  const chat = calls.find((call) => call.kind === "chat")!;
  const payload = JSON.parse(chat.body) as {
    messages: Array<{ parts: Array<Record<string, unknown>> }>;
  };
  const parts = payload.messages[0].parts;
  const filePart = parts.find((part) => part.type === "file")!;
  assert.equal(filePart.filename, "adapt-test.png");
  assert.equal(filePart.url, SIGNED_URL);
  assert.equal(filePart.path, STORAGE_PATH);
  assert.equal(filePart.mediaType, "image/png");
  assert.equal(filePart.size, SHAPES_PNG.length);
  assert.equal(filePart.source, "attached");
  assert.deepEqual(
    parts.filter((part) => part.type === "text").map((part) => part.text),
    ["Descreva exatamente a imagem."]
  );

  const deletion = calls.find((call) => call.kind === "delete")!;
  assert.equal(deletion.method, "DELETE");
  assert.deepEqual(JSON.parse(deletion.body), { filesPaths: [STORAGE_PATH] });
});

test("deletes uploaded files on non-streaming responses too", async () => {
  const { calls } = await executeWithImage({
    stream: false,
    stub: { streamEvents: [{ type: "text-delta", id: "text-0", delta: "ok" }, { type: "finish" }] },
  });
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["upload", "chat", "delete"]
  );
});

test("deduplicates repeated image references into one upload and one deletion", async () => {
  const { calls } = await executeWithImage({ dataUrls: [DATA_URL, DATA_URL] });
  assert.equal(calls.filter((call) => call.kind === "upload").length, 1);
  assert.equal(calls.filter((call) => call.kind === "delete").length, 1);
  const chat = calls.find((call) => call.kind === "chat")!;
  const payload = JSON.parse(chat.body) as {
    messages: Array<{ parts: Array<Record<string, unknown>> }>;
  };
  assert.equal(payload.messages[0].parts.filter((part) => part.type === "file").length, 2);
});

test("cleans already-uploaded files when a later image upload fails", async () => {
  let uploadCalls = 0;
  const stub = stubAdapta({
    uploadResponses: [
      uploadOk("first.png", "user@example.com/png/first.png"),
      () => {
        uploadCalls += 1;
        return Response.json(
          { success: false, details: { errorCode: 231, message: "Erro ao fazer upload" } },
          { status: 500 }
        );
      },
    ],
  });
  const { response } = await new AdaptaWebExecutor().execute({
    model: "adapta-claude-5-5-sonnet",
    body: {
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: DATA_URL } },
            { type: "image_url", image_url: { url: DATA_URL_2 } },
            { type: "text", text: "duas imagens" },
          ],
        },
      ],
    },
    stream: true,
    credentials: { apiKey: "__client=upload-failure-cookie" },
    signal: null,
  });
  assert.equal(response.status, 502);
  assert.equal(uploadCalls, 1);
  const deletion = stub.calls.find((call) => call.kind === "delete");
  assert.ok(deletion, "the successful upload must be rolled back");
  assert.deepEqual(JSON.parse(deletion!.body), {
    filesPaths: ["user@example.com/png/first.png"],
  });
  assert.equal(
    stub.calls.some((call) => call.kind === "chat"),
    false
  );
});

test("deletes uploaded files when the chat request fails", async () => {
  const { calls, response } = await executeWithImage({
    stream: true,
    stub: { chatErrorStatus: 502 },
  });
  assert.equal(response.status, 502);
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["upload", "chat", "delete"]
  );
});

test("text-only requests do not upload or delete anything", async () => {
  const stub = stubAdapta();
  const { response } = await new AdaptaWebExecutor().execute({
    model: "adapta-one",
    body: { messages: [{ role: "user", content: "olá" }] },
    stream: true,
    credentials: { apiKey: "__client=text-only-cookie" },
    signal: null,
  });
  await response.text();
  assert.deepEqual(
    stub.calls.map((call) => call.kind),
    ["chat"]
  );
});
