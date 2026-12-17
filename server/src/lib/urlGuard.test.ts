import { describe, expect, it } from "vitest";
import { assertSafeWebhookUrl, isPrivateOrReservedIp, UrlGuardError } from "./urlGuard.js";

describe("urlGuard — SSRF protection (#360)", () => {
  describe("isPrivateOrReservedIp", () => {
    it.each([
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.5",
    ])("blocks private or reserved IP %s", (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    });

    it.each(["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"])(
      "allows public routable IP %s",
      (ip) => {
        expect(isPrivateOrReservedIp(ip)).toBe(false);
      },
    );
  });

  describe("assertSafeWebhookUrl", () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

    it("accepts a valid public HTTPS URL", async () => {
      const url = await assertSafeWebhookUrl("https://hooks.example.com/mindvault", {
        lookup: publicLookup,
      });
      expect(url.hostname).toBe("hooks.example.com");
    });

    it("rejects non-HTTPS URLs by default", async () => {
      await expect(
        assertSafeWebhookUrl("http://hooks.example.com/mindvault", { lookup: publicLookup }),
      ).rejects.toMatchObject({ name: "UrlGuardError", code: "UNSUPPORTED_PROTOCOL" });

      await expect(
        assertSafeWebhookUrl("file:///etc/passwd", { lookup: publicLookup }),
      ).rejects.toBeInstanceOf(UrlGuardError);
    });

    it("rejects URLs containing embedded credentials", async () => {
      await expect(
        assertSafeWebhookUrl("https://user:pass@hooks.example.com/cb", { lookup: publicLookup }),
      ).rejects.toMatchObject({ code: "CREDENTIALS_NOT_ALLOWED" });
    });

    it.each([
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://service.internal/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.42/hook",
      "https://192.168.0.10/hook",
      "https://[::1]/hook",
    ])("rejects blocked/SSRF target %s", async (target) => {
      await expect(assertSafeWebhookUrl(target, { lookup: publicLookup })).rejects.toBeInstanceOf(
        UrlGuardError,
      );
    });

    it("rejects hostnames that resolve to a private IP (DNS rebinding / dual-stack)", async () => {
      const mixedLookup = async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ];

      await expect(
        assertSafeWebhookUrl("https://evil.example.com/hook", { lookup: mixedLookup }),
      ).rejects.toMatchObject({ code: "PRIVATE_IP_BLOCKED" });
    });

    it("rejects hostnames whose DNS lookup fails", async () => {
      const failingLookup = async () => {
        throw new Error("ENOTFOUND");
      };

      await expect(
        assertSafeWebhookUrl("https://nonexistent.example.invalid/hook", { lookup: failingLookup }),
      ).rejects.toMatchObject({ code: "DNS_RESOLUTION_FAILED" });
    });
  });
});
