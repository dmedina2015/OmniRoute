import type {
  AdaptaFilePart,
  AdaptaMessage,
  AdaptaPart,
  OpenAIMessage,
  OpenAIToolCallMsg,
} from "./types.ts";
import { MODEL_KEY_MAP } from "./modelKeys.ts";
import { getTopLevelImageRef, type AdaptaUploadedFile } from "./media.ts";

/** Extract plain text from an OpenAI message content (string or content-parts array). */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: Record<string, unknown>) => c.type === "text")
      .map((c: Record<string, unknown>) => String(c.text ?? ""))
      .join("");
  }
  return String(content ?? "");
}

/**
 * Metadata for an assistant turn. The OpenAI history does not say which model wrote each
 * turn: use the turn's own `model` when the client sends a known one; otherwise leave
 * metadata.model out instead of crediting the turn to the model of the current request.
 */
function assistantTurnMetadata(
  msg: OpenAIMessage,
  chatId: string,
  messageId: string
): Record<string, unknown> {
  const turnModel = typeof msg.model === "string" ? msg.model.trim() : "";
  const model = Object.hasOwn(MODEL_KEY_MAP, turnModel) ? MODEL_KEY_MAP[turnModel] : undefined;
  return { ...(model ? { model } : {}), chatId, messageId, isPaused: false };
}

/**
 * Render an assistant's tool_calls into the text protocol the model was taught.
 *
 * Adapta's wire format has no `tool` role and no `tool_calls` field, so a history
 * re-send would otherwise lose the model's own prior call: it would see its answer
 * without the call that produced it and re-emit the same call forever. The envelope
 * matches whichever protocol the contract asked for, so the replayed history reads
 * the same way as the live conversation.
 */
export function renderAssistantToolCalls(
  toolCalls: OpenAIToolCallMsg[],
  format: "tool-json" | "bash" = "tool-json"
): string[] {
  const lines: string[] = [];
  for (const tc of toolCalls) {
    const fnName = tc?.function?.name;
    if (!fnName) continue;
    const args = tc.function?.arguments ?? "{}";
    if (format === "bash") {
      let command = "";
      try {
        const parsed = JSON.parse(args) as Record<string, unknown>;
        command = typeof parsed.command === "string" ? parsed.command : "";
      } catch {
        command = "";
      }
      if (command) lines.push("```bash\n" + command + "\n```");
      continue;
    }
    lines.push(`<tool>{"name":${JSON.stringify(fnName)},"arguments":${args}}</tool>`);
  }
  return lines;
}

export interface BuildAdaptaMessagesOptions {
  /** Protocol used to replay the assistant's own tool calls into the history. */
  toolCallFormat?: "tool-json" | "bash";
  /** Uploaded image metadata keyed by the original image reference. */
  uploadedImages?: ReadonlyMap<string, AdaptaUploadedFile>;
}

function makeUploadedFilePart(file: AdaptaUploadedFile): AdaptaFilePart {
  return {
    type: "file",
    id: crypto.randomUUID(),
    filename: file.fileName,
    url: file.signedUrl,
    ...(file.filePathOnStorage ? { path: file.filePathOnStorage } : {}),
    size: file.fileSizeInBytes,
    mediaType: file.fileMimeType,
    source: "attached",
    uploadedAt: new Date().toISOString(),
  };
}

function buildContentParts(
  content: unknown,
  uploadedImages?: ReadonlyMap<string, AdaptaUploadedFile>
): AdaptaPart[] {
  const fileParts: AdaptaFilePart[] = [];
  const textChunks: string[] = [];

  if (typeof content === "string") {
    textChunks.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        textChunks.push(part);
        continue;
      }
      const record = part && typeof part === "object" ? (part as Record<string, unknown>) : null;
      if (!record) continue;
      const imageRef = getTopLevelImageRef(record);
      if (imageRef) {
        const uploaded = uploadedImages?.get(imageRef);
        if (uploaded) fileParts.push(makeUploadedFilePart(uploaded));
        continue;
      }
      if (
        (record.type === "text" || record.type === "input_text") &&
        typeof record.text === "string"
      ) {
        textChunks.push(record.text);
      }
    }
  } else if (content != null) {
    textChunks.push(String(content));
  }

  const text = textChunks.join("");
  const parts: AdaptaPart[] = [...fileParts];
  if (text.trim()) parts.push({ type: "text", text });
  return parts;
}

/**
 * Build the Adapta messages array.
 *
 * Adapta only accepts `user`/`assistant` turns with `parts[]`, so the OpenAI history
 * has to be folded:
 *  - `system`/`developer` content is split into *leading* (before the first real turn —
 *    the client's own prompt) and *trailing* (after the last one — the tool contract,
 *    which `prepareToolMessages()` deliberately appends last). Gluing both to turn 1
 *    buried the contract inside a large client prompt and the model then claimed it had
 *    no tools; the trailing block must stay the last thing the model reads.
 *  - `tool` results become labeled user turns, because Adapta has no `tool` role.
 *  - an assistant turn that only called a tool has `content: null`; its calls are
 *    rendered back into the text so the model still sees what it asked for.
 *  - image parts become `file` parts backed by an already-uploaded Adapta file.
 */
export function buildAdaptaMessages(
  messages: OpenAIMessage[],
  chatId: string,
  options: BuildAdaptaMessagesOptions = {}
): AdaptaMessage[] {
  const toolCallFormat = options.toolCallFormat ?? "tool-json";

  let lastNonSystemIdx = -1;
  messages.forEach((msg, idx) => {
    const role = msg.role === "developer" ? "system" : msg.role;
    if (role !== "system") lastNonSystemIdx = idx;
  });

  let leadingSystemText = "";
  let trailingSystemText = "";
  const rest: OpenAIMessage[] = [];

  messages.forEach((msg, idx) => {
    const role = msg.role === "developer" ? "system" : msg.role;
    if (role === "system") {
      const text = extractText(msg.content);
      if (idx > lastNonSystemIdx) {
        trailingSystemText += (trailingSystemText ? "\n" : "") + text;
      } else {
        leadingSystemText += (leadingSystemText ? "\n" : "") + text;
      }
      return;
    }
    rest.push(msg);
  });

  // tool_call_id -> function name, so a tool-result turn can name what produced it.
  const callIdToName = new Map<string, string>();
  for (const msg of rest) {
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      if (tc?.id && typeof tc.function?.name === "string") {
        callIdToName.set(String(tc.id), tc.function.name);
      }
    }
  }

  const adapted: AdaptaMessage[] = [];
  let systemInjected = false;

  for (const msg of rest) {
    if (msg.role === "tool") {
      const contentParts = buildContentParts(msg.content, options.uploadedImages);
      if (contentParts.length === 0) continue;
      const name = msg.name || callIdToName.get(String(msg.tool_call_id ?? "")) || "tool";
      const fileParts = contentParts.filter((part): part is AdaptaFilePart => part.type === "file");
      const text = contentParts
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      adapted.push({
        id: crypto.randomUUID(),
        role: "user",
        parts: [
          ...fileParts,
          { type: "text", text: `[Tool result: ${name}]${text ? `\n${text}` : ""}` },
        ],
      });
      continue;
    }

    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const id = crypto.randomUUID();

    if (msg.role === "assistant") {
      let text = extractText(msg.content);
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const callLines = renderAssistantToolCalls(msg.tool_calls, toolCallFormat);
        text = [text.trim(), ...callLines].filter(Boolean).join("\n\n");
      }
      if (!text.trim()) continue;
      adapted.push({
        id,
        role: "assistant",
        parts: [{ type: "text", text }],
        metadata: assistantTurnMetadata(msg, chatId, id),
        state: "done",
      });
      continue;
    }

    const parts = buildContentParts(msg.content, options.uploadedImages);
    if (parts.length === 0) continue;

    if (!systemInjected && leadingSystemText) {
      const textPart = parts.find(
        (part): part is { type: "text"; text: string } => part.type === "text"
      );
      if (textPart) {
        textPart.text = `${leadingSystemText}\n\n${textPart.text}`;
      } else {
        parts.push({ type: "text", text: leadingSystemText });
      }
      systemInjected = true;
    }

    adapted.push({ id, role: "user", parts });
  }

  if (trailingSystemText) {
    adapted.push({
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: trailingSystemText }],
    });
  }

  return adapted;
}
