import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { createClient } from "@supabase/supabase-js";
import { config } from "../config.js";

const supabase = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_KEY);
const bucket = config.SUPABASE_STORAGE_BUCKET;

export class StorageDownloadError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "StorageDownloadError";
    this.status = status;
  }
}

export interface StreamFileOptions {
  /** Raw HTTP `Range` request header (e.g. `bytes=0-1048575`). */
  rangeHeader?: string;
  /** Optional `If-None-Match` ETag header for conditional requests. */
  ifNoneMatch?: string;
  /** AbortSignal tied to client disconnect for immediate upstream cancellation. */
  signal?: AbortSignal;
  /** Injectable fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
}

export interface FileStreamResult {
  status: 200 | 206 | 304 | 416;
  stream: Readable | null;
  mimeType: string;
  contentLength?: number;
  contentRange?: string;
  etag?: string;
  acceptRanges: string;
}

/**
 * Build the authenticated Supabase Storage object URL with each path segment encoded.
 */
export function createStorageObjectUrl(
  supabaseUrl: string,
  storageBucket: string,
  storagePath: string,
): string {
  const baseUrl = supabaseUrl.replace(/\/+$/, "");
  const encodedPath = storagePath
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${baseUrl}/storage/v1/object/${encodeURIComponent(storageBucket)}/${encodedPath}`;
}

export async function uploadFile(
  resourceId: string,
  fileBuffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<string> {
  const storagePath = `${resourceId}/${filename}`;

  const { error } = await supabase.storage.from(bucket).upload(storagePath, fileBuffer, {
    contentType: mimeType,
    upsert: false,
  });

  if (error) throw new Error(`Upload failed: ${error.message}`);

  return storagePath;
}

export async function downloadFile(
  storagePath: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const { data, error } = await supabase.storage.from(bucket).download(storagePath);

  if (error) throw new Error(`Download failed: ${error.message}`);

  const buffer = Buffer.from(await data.arrayBuffer());
  const mimeType = data.type || "application/octet-stream";

  return { buffer, mimeType };
}

/**
 * Stream a file directly from Supabase Storage without buffering the payload
 * into the Node heap. Supports HTTP `Range` (`206 Partial Content` / `416`),
 * `ETag` / `If-None-Match` (`304`), and explicit `AbortSignal` cleanup on
 * client disconnect.
 */
export async function streamFile(
  storagePath: string,
  options: StreamFileOptions = {},
): Promise<FileStreamResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const url = createStorageObjectUrl(config.SUPABASE_URL, bucket, storagePath);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.SUPABASE_SERVICE_KEY}`,
    apikey: config.SUPABASE_SERVICE_KEY,
  };

  if (options.rangeHeader) {
    headers.Range = options.rangeHeader;
  }
  if (options.ifNoneMatch) {
    headers["If-None-Match"] = options.ifNoneMatch;
  }

  const response = await fetchFn(url, {
    method: "GET",
    headers,
    signal: options.signal,
  });

  const mimeType = response.headers.get("content-type") || "application/octet-stream";
  const etag = response.headers.get("etag") ?? undefined;
  const contentRange = response.headers.get("content-range") ?? undefined;
  const acceptRanges = response.headers.get("accept-ranges") || "bytes";
  const rawLength = response.headers.get("content-length");
  const parsedLength = rawLength !== null ? Number(rawLength) : undefined;
  const contentLength =
    parsedLength !== undefined && Number.isSafeInteger(parsedLength) && parsedLength >= 0
      ? parsedLength
      : undefined;

  if (response.status === 304 || response.status === 416) {
    await response.body?.cancel().catch(() => undefined);
    return {
      status: response.status,
      stream: null,
      mimeType,
      contentLength,
      contentRange,
      etag,
      acceptRanges,
    };
  }

  if (response.status !== 200 && response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new StorageDownloadError(
      `Download failed with status ${response.status}`,
      response.status,
    );
  }

  const nodeStream = response.body
    ? Readable.fromWeb(response.body as unknown as NodeWebReadableStream)
    : Readable.from([]);

  if (options.signal) {
    const onAbort = () => {
      if (!nodeStream.destroyed) {
        const abortReason =
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : Object.assign(new Error("Download aborted by client"), { name: "AbortError" });
        nodeStream.destroy(abortReason);
      }
    };

    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
      const detach = () => {
        options.signal?.removeEventListener("abort", onAbort);
      };
      nodeStream.once("close", detach);
      nodeStream.once("end", detach);
      nodeStream.once("error", detach);
    }
  }

  return {
    status: response.status,
    stream: nodeStream,
    mimeType,
    contentLength,
    contentRange,
    etag,
    acceptRanges,
  };
}

export async function deleteFile(storagePath: string): Promise<void> {
  const { error } = await supabase.storage.from(bucket).remove([storagePath]);

  if (error) throw new Error(`Delete failed: ${error.message}`);
}
