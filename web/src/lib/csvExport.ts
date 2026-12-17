/**
 * Formula-safe RFC 4180 CSV export utilities (issues #374, #375).
 * Neutralizes spreadsheet formula injection prefixes (=, +, -, @, tab, CR).
 */

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_WS_FORMULA_RE = /^\s+[=+\-@]/;

/**
 * Neutralizes spreadsheet formula prefixes and applies RFC 4180 CSV escaping.
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const neutralized =
    FORMULA_PREFIX_RE.test(raw) || LEADING_WS_FORMULA_RE.test(raw) ? `'${raw}` : raw;

  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

/**
 * Builds a complete CSV document with header and data rows, neutralizing every
 * cell against formula injection.
 */
export function buildCsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines = [
    headers.map((h) => sanitizeCsvCell(h)).join(","),
    ...rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(",")),
  ];
  return lines.join("\r\n");
}

/**
 * Triggers a client-side file download from string content.
 */
export function downloadTextFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
