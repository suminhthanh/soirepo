import { describe, expect, it } from "vitest";
import { validateRuntimeConfig } from "../../apps/gateway/src/config-guard.js";

describe("Production & staging runtime config guard", () => {
  it("allows local fixture mode without secrets", () => {
    const res = validateRuntimeConfig({ APP_ENV: "local", AI_REVIEWER: "fixture" });
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("rejects fixture reviewer, localhost, HTTP, missing secrets, and shared role tokens in staging/production", () => {
    const res = validateRuntimeConfig({
      APP_ENV: "production",
      PUBLIC_BASE_URL: "http://localhost:4321",
      AI_REVIEWER: "fixture",
      AI_GATEWAY_BASE_URL: "http://internal.local",
      PSEUDONYM_HMAC_KEY: "shared-secret-value-1234",
      CONTACT_ENCRYPTION_KEY: "shared-secret-value-1234"
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("https://"))).toBe(true);
    expect(res.errors.some((e) => e.includes("AI_REVIEWER=fixture"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Role separation violation"))).toBe(true);
  });

  it("passes with distinct secrets and HTTPS endpoints without leaking secret values", () => {
    const res = validateRuntimeConfig({
      APP_ENV: "staging",
      PUBLIC_BASE_URL: "https://soirepo.zerobin.cc",
      AI_REVIEWER: "openai_responses",
      AI_GATEWAY_BASE_URL: "https://api.zerobin.cc/v1",
      AI_MODEL: "gpt-6.2-luna",
      SCANNER_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
      TELEGRAM_BOT_TOKEN: "tg-token-secret-12345",
      TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret-12345",
      GITHUB_WEBHOOK_SECRET: "gh-webhook-secret-12345",
      AI_API_KEY: "ai-api-key-secret-12345",
      PSEUDONYM_HMAC_KEY: "hmac-key-secret-12345",
      CONTACT_ENCRYPTION_KEY: "contact-enc-secret-12345",
      INTERNAL_INTAKE_TOKEN: "intake-token-secret-12345",
      WORKER_AUTH_TOKEN: "worker-token-secret-12345"
    });
    expect(res.valid).toBe(true);
    expect(JSON.stringify(res.redactedSummary)).not.toContain("secret-12345");
    expect(res.redactedSummary.secrets_present).toBe(true);
  });
});
