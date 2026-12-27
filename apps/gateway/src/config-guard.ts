/**
 * Production & staging runtime configuration guard (plan.md — Chuẩn môi trường).
 * Rejects fixture mode, localhost/HTTP endpoints, missing secrets, or shared role tokens
 * whenever APP_ENV is staging or production. Never logs or returns secret values.
 */
export interface RuntimeEnvLike {
  APP_ENV?: string;
  PUBLIC_BASE_URL?: string;
  PUBLIC_REPOSITORY?: string;
  AI_REVIEWER?: string;
  AI_GATEWAY_BASE_URL?: string;
  AI_MODEL?: string;
  SCANNER_IMAGE_DIGEST?: string;
  DAILY_AI_BUDGET_USD?: string;
  DAILY_REVIEW_LIMIT?: string;
  DAILY_VIDEO_LIMIT?: string;
  TELEGRAM_USERNAME?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  AI_API_KEY?: string;
  PSEUDONYM_HMAC_KEY?: string;
  CONTACT_ENCRYPTION_KEY?: string;
  INTERNAL_INTAKE_TOKEN?: string;
  WORKER_AUTH_TOKEN?: string;
  VIDEO_ENABLED?: string;
  DAILY_ENABLED?: string;
  PRIVATE_SCAN_ENABLED?: string;
  PUBLICATION_ENABLED?: string;
  INTAKE_ENABLED?: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  redactedSummary: Record<string, string | boolean>;
}

export function validateRuntimeConfig(env: RuntimeEnvLike): ConfigValidationResult {
  const errors: string[] = [];
  const appEnv = (env.APP_ENV ?? "local").toLowerCase();
  const isStrict = appEnv === "staging" || appEnv === "production";

  if (isStrict) {
    if (!env.PUBLIC_BASE_URL || !env.PUBLIC_BASE_URL.startsWith("https://")) {
      errors.push("PUBLIC_BASE_URL must use https:// in staging/production");
    } else if (/^https:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(env.PUBLIC_BASE_URL)) {
      errors.push("PUBLIC_BASE_URL must not point to localhost in staging/production");
    }

    if ((env.AI_REVIEWER ?? "fixture") === "fixture") {
      errors.push("AI_REVIEWER=fixture is forbidden in staging/production");
    }

    if (!env.AI_GATEWAY_BASE_URL || !env.AI_GATEWAY_BASE_URL.startsWith("https://")) {
      errors.push("AI_GATEWAY_BASE_URL must use https:// in staging/production");
    }
    if (!env.AI_MODEL || !env.AI_MODEL.trim()) {
      errors.push("AI_MODEL is required in staging/production");
    }
    if (!env.SCANNER_IMAGE_DIGEST || !/^sha256:[a-f0-9]{64}$/.test(env.SCANNER_IMAGE_DIGEST)) {
      errors.push("SCANNER_IMAGE_DIGEST must be a pinned sha256 digest in staging/production");
    }

    const requiredSecrets: Array<keyof RuntimeEnvLike> = [
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_WEBHOOK_SECRET",
      "GITHUB_WEBHOOK_SECRET",
      "AI_API_KEY",
      "PSEUDONYM_HMAC_KEY",
      "CONTACT_ENCRYPTION_KEY",
      "INTERNAL_INTAKE_TOKEN",
      "WORKER_AUTH_TOKEN"
    ];
    for (const key of requiredSecrets) {
      if (!env[key] || String(env[key]).trim().length < 12) {
        errors.push(`Missing or too-short required secret: ${key}`);
      }
    }

    // Role separation: forbid reusing identical tokens across distinct security roles
    const distinctPairs: Array<[keyof RuntimeEnvLike, keyof RuntimeEnvLike]> = [
      ["PSEUDONYM_HMAC_KEY", "CONTACT_ENCRYPTION_KEY"],
      ["INTERNAL_INTAKE_TOKEN", "WORKER_AUTH_TOKEN"],
      ["TELEGRAM_WEBHOOK_SECRET", "GITHUB_WEBHOOK_SECRET"],
      ["INTERNAL_INTAKE_TOKEN", "TELEGRAM_WEBHOOK_SECRET"],
      ["WORKER_AUTH_TOKEN", "GITHUB_WEBHOOK_SECRET"]
    ];
    for (const [a, b] of distinctPairs) {
      if (env[a] && env[b] && env[a] === env[b]) {
        errors.push(`Role separation violation: ${a} and ${b} must not share the same secret`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    redactedSummary: {
      app_env: appEnv,
      public_repository: env.PUBLIC_REPOSITORY ?? "suminhthanh/soirepo",
      public_base_url: env.PUBLIC_BASE_URL ?? "",
      ai_reviewer: env.AI_REVIEWER ?? "fixture",
      ai_model: env.AI_MODEL ?? "",
      telegram_username: env.TELEGRAM_USERNAME ?? "",
      video_enabled: env.VIDEO_ENABLED === "true",
      daily_enabled: env.DAILY_ENABLED === "true",
      private_scan_enabled: env.PRIVATE_SCAN_ENABLED === "true",
      publication_enabled: env.PUBLICATION_ENABLED === "true",
      intake_enabled: env.INTAKE_ENABLED === "true",
      secrets_present: Boolean(
        env.TELEGRAM_BOT_TOKEN &&
          env.TELEGRAM_WEBHOOK_SECRET &&
          env.GITHUB_WEBHOOK_SECRET &&
          env.AI_API_KEY &&
          env.PSEUDONYM_HMAC_KEY &&
          env.CONTACT_ENCRYPTION_KEY &&
          env.INTERNAL_INTAKE_TOKEN &&
          env.WORKER_AUTH_TOKEN
      )
    }
  };
}
