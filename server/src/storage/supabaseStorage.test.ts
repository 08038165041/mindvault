import { describe, it, expect, vi } from "vitest";

vi.mock("../config.js", () => ({
  config: {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_KEY: "test-service-key",
    SUPABASE_STORAGE_BUCKET: "resources",
  },
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      from: () => ({
        upload: vi.fn(),
        download: vi.fn(),
        remove: vi.fn(),
      }),
    },
  }),
}));

const { streamFile, createStorageObjectUrl, StorageDownloadError } =
  await import("./supabaseStorage.js");

function makeWebStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("supabaseStorage streaming downloads (#356)", () => {
  it("builds properly encoded Supabase Storage object URLs", () => {
    expect(
      createStorageObjectUrl("https://example.supabase.co/", "resources", "res 1/my file.pdf"),
    ).toBe("https://example.supabase.co/storage/v1/object/resources/res%201/my%20file.pdf");
  });

  it("streams 200 responses chunk-by-chunk and propagates ETag and Content-Length", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(makeWebStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]), {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-length": "6",
          etag: '"etag-123"',
          "accept-ranges": "bytes",
        },
      });
    });

    const result = await streamFile("res-1/doc.pdf", {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result.status).toBe(200);
    expect(result.mimeType).toBe("application/pdf");
    expect(result.contentLength).toBe(6);
    expect(result.etag).toBe('"etag-123"');
    expect(result.acceptRanges).toBe("bytes");
    expect(result.stream).not.toBeNull();

    const received: Buffer[] = [];
    for await (const chunk of result.stream!) {
      received.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });

  it("forwards Range and If-None-Match headers and returns 206 Partial Content metadata", async () => {
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Range).toBe("bytes=0-3");
      expect((init?.headers as Record<string, string>)["If-None-Match"]).toBe('"etag-old"');
      return new Response(makeWebStream([new Uint8Array([10, 11, 12, 13])]), {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "4",
          "content-range": "bytes 0-3/100",
          etag: '"etag-new"',
          "accept-ranges": "bytes",
        },
      });
    });

    const result = await streamFile("res-1/archive.zip", {
      rangeHeader: "bytes=0-3",
      ifNoneMatch: '"etag-old"',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result.status).toBe(206);
    expect(result.contentRange).toBe("bytes 0-3/100");
    expect(result.contentLength).toBe(4);
    expect(result.etag).toBe('"etag-new"');
  });

  it("handles 416 Range Not Satisfiable and 304 Not Modified without opening a body stream", async () => {
    const mockFetch416 = vi.fn(async () => {
      return new Response(null, {
        status: 416,
        headers: { "content-range": "bytes */50" },
      });
    });

    const res416 = await streamFile("res-1/file.bin", {
      rangeHeader: "bytes=100-200",
      fetchImpl: mockFetch416 as unknown as typeof fetch,
    });
    expect(res416.status).toBe(416);
    expect(res416.stream).toBeNull();
    expect(res416.contentRange).toBe("bytes */50");

    const mockFetch304 = vi.fn(async () => {
      return new Response(null, {
        status: 304,
        headers: { etag: '"etag-same"' },
      });
    });

    const res304 = await streamFile("res-1/file.bin", {
      ifNoneMatch: '"etag-same"',
      fetchImpl: mockFetch304 as unknown as typeof fetch,
    });
    expect(res304.status).toBe(304);
    expect(res304.stream).toBeNull();
    expect(res304.etag).toBe('"etag-same"');
  });

  it("throws StorageDownloadError on non-OK upstream status and destroys stream on AbortSignal", async () => {
    const mockFetch404 = vi.fn(async () => new Response("not found", { status: 404 }));
    await expect(
      streamFile("res-1/missing.bin", { fetchImpl: mockFetch404 as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(StorageDownloadError);

    const controller = new AbortController();
    const mockFetchOpen = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // stay open until aborted
            },
          }),
          { status: 200, headers: { "content-type": "application/octet-stream" } },
        ),
    );

    const openResult = await streamFile("res-1/large.bin", {
      signal: controller.signal,
      fetchImpl: mockFetchOpen as unknown as typeof fetch,
    });

    const errorPromise = new Promise<Error>((resolve) => {
      openResult.stream!.once("error", (err) => resolve(err));
    });
    controller.abort(new Error("client disconnected"));
    const err = await errorPromise;
    expect(err.message).toContain("client disconnected");
    expect(openResult.stream!.destroyed).toBe(true);
  });
});
