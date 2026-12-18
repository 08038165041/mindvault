/**
 * RFC 9110 single byte-range header parsing and Content-Range formatting.
 */

export type ParsedByteRange =
  | { kind: "valid"; start: number; end: number; totalSize: number }
  | { kind: "unsatisfiable"; totalSize: number }
  | { kind: "malformed" };

const SINGLE_BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Parse a single HTTP `Range` header (e.g. `bytes=0-1023`, `bytes=500-`, `bytes=-500`)
 * against a known resource `totalSize`.
 *
 * Multi-range headers (`bytes=0-1, 4-5`) and non-byte units are treated as `malformed`
 * so callers can ignore the Range header and serve the full representation per RFC 9110.
 */
export function parseByteRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (!Number.isInteger(totalSize) || totalSize < 0) {
    return { kind: "malformed" };
  }

  const trimmed = rangeHeader.trim();
  const match = SINGLE_BYTE_RANGE_RE.exec(trimmed);
  if (!match) {
    return { kind: "malformed" };
  }

  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") {
    return { kind: "malformed" };
  }

  if (totalSize === 0) {
    return { kind: "unsatisfiable", totalSize };
  }

  // Suffix byte-range: `bytes=-N` (last N bytes)
  if (rawStart === "") {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable", totalSize };
    }
    const start = Math.max(0, totalSize - suffixLength);
    const end = totalSize - 1;
    return { kind: "valid", start, end, totalSize };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0) {
    return { kind: "malformed" };
  }

  if (start >= totalSize) {
    return { kind: "unsatisfiable", totalSize };
  }

  // Open-ended range: `bytes=N-`
  if (rawEnd === "") {
    return { kind: "valid", start, end: totalSize - 1, totalSize };
  }

  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < 0) {
    return { kind: "malformed" };
  }

  if (parsedEnd < start) {
    return { kind: "unsatisfiable", totalSize };
  }

  const end = Math.min(parsedEnd, totalSize - 1);
  return { kind: "valid", start, end, totalSize };
}

/** Format `Content-Range` for a 206 Partial Content response. */
export function formatContentRange(start: number, end: number, totalSize: number): string {
  return `bytes ${start}-${end}/${totalSize}`;
}

/** Format `Content-Range` for a 416 Range Not Satisfiable response. */
export function formatUnsatisfiableContentRange(totalSize: number): string {
  return `bytes */${totalSize}`;
}
