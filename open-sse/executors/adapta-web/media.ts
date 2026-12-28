/**
 * Adapta image input support.
 *
 * Adapta's harness only gives `analyzeImages` the images it already knows about from
 * the account's file storage. Arbitrary URLs and data URIs are ignored by the chat
 * stream, but an uploaded file can be attached directly by sending a `file` part with
 * `url` (signed URL) / `path` (`filePathOnStorage`).
 *
 * Flow:
 *  1. Validate/download image parts from the OpenAI request (data URI or public HTTPS).
 *  2. Upload each unique image to `POST https://api-agent.adapta.one/api/file/upload/v2`
 *     (multipart field `file`).
 *  3. Attach the returned `signedUrl` / `filePathOnStorage` as a `file` part in the
 *     Adapta message.
 *  4. Delete every uploaded file through `DELETE /api/files/delete/v1` after the
 *     upstream stream has finished (or failed) so the account storage is not left
 *     with OmniRoute-owned files.
 */

import { fetchRemoteMedia } from "@/shared/network/remoteImageFetch";
import type { ExecutorLog } from "../base.ts";
import { sniffCursorImageFormat } from "../../utils/cursorImages.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import {
  ADAPTA_APP_URL,
  ADAPTA_FILES_DELETE_URL,
  ADAPTA_FILE_UPLOAD_URL,
  ADAPTA_USER_AGENT,
} from "./constants.ts";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_REQUEST = 10;
const DATA_URI_RE = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const CLEANUP_TIMEOUT_MS = 10_000;

export interface AdaptaUploadedFile {
  fileName: string;
  fileType: string;
  fileSizeInBytes: number;
  signedUrl: string;
  fileMimeType: string;
  filePathOnStorage: string;
}

export class AdaptaImageError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "AdaptaImageError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function imageUrlFrom(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  const record = asRecord(value);
  if (typeof record?.url === "string" && record.url.trim()) return record.url.trim();
  return null;
}

/** Extract the image reference from one top-level OpenAI/Anthropic content part. */
export function getTopLevelImageRef(part: unknown): string | null {
  const record = asRecord(part);
  if (!record) return null;
  const type = typeof record.type === "string" ? record.type : undefined;
  if (type === "image_url" || type === "input_image") {
    return imageUrlFrom(record.image_url ?? record.input_image);
  }
  if ("image_url" in record || "input_image" in record) {
    return imageUrlFrom(record.image_url ?? record.input_image);
  }
  if (type === "image") {
    const source = asRecord(record.source);
    if (source?.type === "base64" && typeof source.data === "string") {
      const media = typeof source.media_type === "string" ? source.media_type : "image/png";
      return `data:${media};base64,${source.data}`;
    }
    if (source?.type === "url" && typeof source.url === "string" && source.url) {
      return source.url;
    }
  }
  return null;
}

/** Collect unique image references from the top-level content parts of all messages. */
export function collectAdaptaImageRefs(messages: ReadonlyArray<{ content?: unknown }>): string[] {
  const refs = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const ref = getTopLevelImageRef(part);
      if (ref) refs.add(ref);
    }
  }
  return [...refs];
}

function decodeDataUri(ref: string): { data: Buffer; mime: string; ext: string } {
  const match = DATA_URI_RE.exec(ref);
  if (!match) {
    throw new AdaptaImageError("Supported images are PNG, JPEG, GIF or WebP (maximum 20 MiB)", 400);
  }
  const payload = match[2];
  if (!payload || payload.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !BASE64_RE.test(payload)) {
    throw new AdaptaImageError("Invalid base64 image or image exceeds 20 MiB", 400);
  }
  const data = Buffer.from(payload, "base64");
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
    throw new AdaptaImageError("Invalid image or image exceeds 20 MiB", 400);
  }
  const format = sniffCursorImageFormat(data);
  if (!format) {
    throw new AdaptaImageError("Unsupported image format", 400);
  }
  return {
    data,
    mime: `image/${format}`,
    ext: format === "jpeg" ? "jpg" : format,
  };
}

async function loadImageBytes(
  ref: string,
  signal?: AbortSignal | null
): Promise<{ data: Buffer; mime: string; ext: string }> {
  if (ref.startsWith("data:")) return decodeDataUri(ref);
  if (!/^https:\/\//i.test(ref)) {
    throw new AdaptaImageError("Image URLs must use HTTPS", 400);
  }
  let result: Awaited<ReturnType<typeof fetchRemoteMedia>>;
  try {
    result = await fetchRemoteMedia(ref, {
      guard: "public-only",
      pinDns: true,
      enforceHttps: true,
      maxBytes: MAX_IMAGE_BYTES,
      signal: signal ?? undefined,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AdaptaImageError("Could not fetch the image from a public HTTPS URL", 400);
  }
  const data = Buffer.from(result.buffer);
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
    throw new AdaptaImageError("Image is empty or exceeds 20 MiB", 400);
  }
  const format = sniffCursorImageFormat(data);
  if (!format) {
    throw new AdaptaImageError("Unsupported image format", 400);
  }
  return {
    data,
    mime: `image/${format}`,
    ext: format === "jpeg" ? "jpg" : format,
  };
}

function uploadHeaders(sessionJwt: string, contentType: string): Record<string, string> {
  return {
    Authorization: `Bearer ${sessionJwt}`,
    "Content-Type": contentType,
    Accept: "application/json",
    "User-Agent": ADAPTA_USER_AGENT,
    Origin: ADAPTA_APP_URL,
    Referer: `${ADAPTA_APP_URL}/agentic-chat`,
  };
}

async function uploadOneImage(options: {
  data: Buffer;
  mime: string;
  ext: string;
  sessionJwt: string;
  signal?: AbortSignal | null;
}): Promise<AdaptaUploadedFile> {
  const filename = `omniroute-image-${crypto.randomUUID()}.${options.ext}`;
  const form = new FormData();
  form.append("file", new Blob([options.data], { type: options.mime }), filename);
  form.append("sharingPermissions", "[]");
  // Serialize the multipart body once so fetch sends a matching Content-Length and
  // boundary; passing FormData straight to fetch hits Adapta's upload endpoint with
  // HTTP 500 errorCode 231 (observed live).
  const encoded = new Request(ADAPTA_FILE_UPLOAD_URL, { method: "POST", body: form });
  const contentType = encoded.headers.get("content-type");
  if (!contentType) {
    throw new AdaptaImageError("Could not build the Adapta image upload request", 502);
  }
  const payload = await encoded.arrayBuffer();

  let response: Response;
  try {
    response = await fetch(ADAPTA_FILE_UPLOAD_URL, {
      method: "POST",
      headers: uploadHeaders(options.sessionJwt, contentType),
      body: payload,
      signal: options.signal ?? undefined,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new AdaptaImageError("Adapta image upload failed", 502);
  }
  const text = await response.text().catch(() => "");
  let body: Record<string, unknown> | null = null;
  try {
    body = asRecord(JSON.parse(text));
  } catch {
    body = null;
  }
  if (!response.ok || body?.success !== true) {
    const details = asRecord(body?.details);
    const upstreamMessage =
      typeof details?.message === "string" ? sanitizeErrorMessage(details.message) : "";
    throw new AdaptaImageError(
      response.status === 401 || response.status === 403
        ? "Adapta session expired while uploading the image"
        : response.status === 429
          ? "Adapta rate limited the image upload — wait and retry"
          : upstreamMessage
            ? `Adapta image upload failed: ${upstreamMessage}`
            : `Adapta image upload failed (HTTP ${response.status})`,
      response.status >= 400 && response.status < 500 ? response.status : 502
    );
  }

  const data = asRecord(body.data);
  const rawFiles = Array.isArray(data?.files) ? data.files : [];
  const file = asRecord(rawFiles[0]);
  if (!file) {
    throw new AdaptaImageError("Adapta image upload returned no file", 502);
  }
  const filePathOnStorage =
    typeof file.filePathOnStorage === "string" ? file.filePathOnStorage.trim() : "";
  const signedUrl = typeof file.signedUrl === "string" ? file.signedUrl.trim() : "";
  if (!filePathOnStorage && !signedUrl) {
    throw new AdaptaImageError("Adapta image upload returned no file location", 502);
  }
  return {
    fileName: typeof file.fileName === "string" && file.fileName ? file.fileName : filename,
    fileType: typeof file.fileType === "string" && file.fileType ? file.fileType : options.ext,
    fileSizeInBytes:
      typeof file.fileSizeInBytes === "number" ? file.fileSizeInBytes : options.data.length,
    signedUrl,
    fileMimeType:
      typeof file.fileMimeType === "string" && file.fileMimeType ? file.fileMimeType : options.mime,
    filePathOnStorage,
  };
}

export interface UploadAdaptaImagesOptions {
  messages: ReadonlyArray<{ content?: unknown }>;
  sessionJwt: string;
  refreshSessionJwt?: () => Promise<string>;
  signal?: AbortSignal | null;
  log?: ExecutorLog | null;
}

export interface UploadAdaptaImagesResult {
  filesByRef: Map<string, AdaptaUploadedFile>;
  uploadedPaths: string[];
  sessionJwt: string;
}

export async function uploadAdaptaImages(
  options: UploadAdaptaImagesOptions
): Promise<UploadAdaptaImagesResult> {
  const refs = collectAdaptaImageRefs(options.messages);
  const filesByRef = new Map<string, AdaptaUploadedFile>();
  const uploadedPaths: string[] = [];
  let sessionJwt = options.sessionJwt;
  if (refs.length === 0) {
    return { filesByRef, uploadedPaths, sessionJwt };
  }
  if (refs.length > MAX_IMAGES_PER_REQUEST) {
    throw new AdaptaImageError(
      `Adapta supports at most ${MAX_IMAGES_PER_REQUEST} images per request`,
      400
    );
  }

  try {
    for (const ref of refs) {
      options.signal?.throwIfAborted();
      const image = await loadImageBytes(ref, options.signal);
      let uploaded: AdaptaUploadedFile | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          uploaded = await uploadOneImage({
            ...image,
            sessionJwt,
            signal: options.signal,
          });
          break;
        } catch (error) {
          const refreshable =
            error instanceof AdaptaImageError &&
            (error.status === 401 || error.status === 403) &&
            attempt === 0 &&
            options.refreshSessionJwt;
          if (!refreshable) throw error;
          try {
            sessionJwt = await options.refreshSessionJwt!();
          } catch {
            throw new AdaptaImageError(
              "Adapta session refresh failed while uploading an image",
              401
            );
          }
        }
      }
      if (!uploaded) throw new AdaptaImageError("Adapta image upload failed", 502);
      filesByRef.set(ref, uploaded);
      if (uploaded.filePathOnStorage) uploadedPaths.push(uploaded.filePathOnStorage);
    }
  } catch (error) {
    await deleteAdaptaFiles({
      paths: uploadedPaths,
      sessionJwt,
      refreshSessionJwt: options.refreshSessionJwt,
      log: options.log,
    });
    // AbortError from a client disconnect should propagate unchanged.
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (error instanceof AdaptaImageError) throw error;
    throw new AdaptaImageError(
      `Could not prepare image for Adapta: ${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`,
      502
    );
  }

  options.log?.info?.(
    "ADAPTA-WEB",
    `Uploaded ${uploadedPaths.length} image file(s) for Adapta analysis`
  );
  return { filesByRef, uploadedPaths, sessionJwt };
}

export interface DeleteAdaptaFilesOptions {
  paths: readonly string[];
  sessionJwt?: string | null;
  refreshSessionJwt?: () => Promise<string>;
  log?: ExecutorLog | null;
}

/** Best-effort deletion of uploaded files; never throws into the request path. */
export async function deleteAdaptaFiles(options: DeleteAdaptaFilesOptions): Promise<void> {
  const paths = [...new Set(options.paths.filter((path) => typeof path === "string" && path))];
  if (paths.length === 0) return;
  let sessionJwt = options.sessionJwt ?? null;

  const send = async (jwt: string): Promise<Response> =>
    fetch(ADAPTA_FILES_DELETE_URL, {
      method: "DELETE",
      headers: uploadHeaders(jwt, "application/json"),
      body: JSON.stringify({ filesPaths: paths }),
      signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    });

  try {
    if (!sessionJwt && options.refreshSessionJwt) {
      sessionJwt = await options.refreshSessionJwt();
    }
    if (!sessionJwt) return;
    let response = await send(sessionJwt);
    if ((response.status === 401 || response.status === 403) && options.refreshSessionJwt) {
      await response.body?.cancel().catch(() => undefined);
      sessionJwt = await options.refreshSessionJwt();
      response = await send(sessionJwt);
    }
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      options.log?.warn?.(
        "ADAPTA-WEB",
        `Could not delete ${paths.length} uploaded image file(s) (HTTP ${response.status})`
      );
      return;
    }
    options.log?.info?.("ADAPTA-WEB", `Deleted ${paths.length} uploaded image file(s)`);
  } catch (error) {
    options.log?.warn?.(
      "ADAPTA-WEB",
      `Could not delete uploaded image file(s): ${sanitizeErrorMessage(
        error instanceof Error ? error.message : String(error)
      )}`
    );
  }
}
