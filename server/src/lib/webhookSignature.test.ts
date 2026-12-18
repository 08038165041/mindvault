import { describe, expect, it } from "vitest";
import {
  generateWebhookSecret,
  maskWebhookSecret,
  signWebhookPayload,
  verifyWebhookSignature,
} from "./webhookSignature.js";

describe("webhookSignature — HMAC-SHA256 signing & verification (#360)", () => {
  const secret = "whsec_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const body = JSON.stringify({
    id: "del_1",
    event: "resource.purchased",
    data: { amount: "1.50" },
  });

  it("generates prefixed high-entropy signing secrets and masks them safely", () => {
    const generated = generateWebhookSecret();
    expect(generated).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(maskWebhookSecret(generated)).toBe(`${generated.slice(0, 6)}...${generated.slice(-4)}`);
  });

  it("signs and verifies a valid payload within timestamp tolerance", () => {
    const ts = 1_750_000_000;
    const { header } = signWebhookPayload(body, secret, ts);

    expect(header).toMatch(/^t=1750000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(body, header, secret, { nowSeconds: ts + 10 })).toBe(true);
  });

  it("rejects a tampered body", () => {
    const ts = 1_750_000_000;
    const { header } = signWebhookPayload(body, secret, ts);
    const tampered = body.replace("1.50", "999.00");

    expect(verifyWebhookSignature(tampered, header, secret, { nowSeconds: ts })).toBe(false);
  });

  it("rejects a signature computed with the wrong secret", () => {
    const ts = 1_750_000_000;
    const { header } = signWebhookPayload(body, secret, ts);

    expect(verifyWebhookSignature(body, header, "whsec_wrong_secret", { nowSeconds: ts })).toBe(
      false,
    );
  });

  it("rejects expired timestamps outside replay tolerance", () => {
    const ts = 1_750_000_000;
    const { header } = signWebhookPayload(body, secret, ts);

    expect(
      verifyWebhookSignature(body, header, secret, { nowSeconds: ts + 301, toleranceSeconds: 300 }),
    ).toBe(false);
  });

  it("rejects malformed signature headers", () => {
    expect(verifyWebhookSignature(body, "", secret)).toBe(false);
    expect(verifyWebhookSignature(body, "v1=deadbeef", secret)).toBe(false);
    expect(verifyWebhookSignature(body, "t=notanumber,v1=deadbeef", secret)).toBe(false);
  });
});
