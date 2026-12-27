import { describe, expect, it } from "vitest";
import { LocalD1Ledger } from "@soirepo/intake";
import {
  AiBudgetLedger,
  buildCliIsolationConfig,
  buildEvidenceBundle,
  D1AiBudgetLedger,
  reviewEvidence,
  type CliSubprocessRequest,
  type CliSubprocessRunner
} from "@soirepo/review";
import { scanSnapshot } from "@soirepo/scanners";
import { loadLocalSkillSnapshot } from "@soirepo/source";

describe("Phase 01 AI review providers, evidence isolation & budget ledger (01.4a–01.4e)", () => {
  it("builds evidence bundle without raw source contents and rejects fabricated evidence_id citations", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    const bundle = buildEvidenceBundle({
      snapshot,
      engines: scanRes.engines,
      findings: scanRes.findings
    });

    // Ensure raw markdown prose is not sent in the evidence bundle
    expect(JSON.stringify(bundle)).not.toContain("static formatting guidelines");

    const validReview = await reviewEvidence(bundle, { provider: "fixture", locale: "vi" });
    expect(validReview.status).toBe("ok");

    const invalidReview = await reviewEvidence(bundle, {
      provider: "fixture",
      locale: "vi",
      simulateInvalidCitation: true
    });
    expect(invalidReview.status).toBe("failed");
    expect(invalidReview.reason).toContain("invalid_evidence_citation");
  });

  it("blocks CLI adapters when tool-disabling is not verified and blocks non-fixture providers without credentials", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });

    const unverifiedCli = await reviewEvidence(bundle, {
      provider: "codex_cli",
      apiKey: "dummy",
      toolsVerifiedDisabled: false
    });
    expect(unverifiedCli.status).toBe("skipped");
    expect(unverifiedCli.reason).toBe("cli_tools_disable_unverified_fallback_required");

    const noCreds = await reviewEvidence(bundle, {
      provider: "openai_responses"
    });
    expect(noCreds.status).toBe("skipped");
    expect(noCreds.reason).toBe("missing_provider_credentials");

    const iso = buildCliIsolationConfig("codex_cli", "https://gateway.soirepo.internal/v1", [
      "https://gateway.soirepo.internal"
    ]);
    expect(iso.toolsDisabled).toBe(true);
    expect(iso.emptyWorkspace).toBe(true);
    expect(iso.tempHome).toBe(true);
    expect(() => buildCliIsolationConfig("codex_cli", "http://untrusted.example/v1")).toThrow(
      /PROVIDER_ENDPOINT_MUST_USE_HTTPS/
    );
    expect(() => buildCliIsolationConfig("codex_cli", "https://untrusted.example/v1")).toThrow(
      /PROVIDER_ENDPOINT_NOT_ALLOWLISTED/
    );
  });

  it("enforces AiBudgetLedger reserve, settle, timeout-as-spent, daily UTC ceiling, and missing price table block", () => {
    const ledger = new AiBudgetLedger(1); // $1.00 = 1_000_000 micro-USD
    const day = "2026-12-27";

    // Missing price table blocks paid provider
    const missingPrice = ledger.reserve({
      reservation_id: "r1",
      utc_day: day,
      provider: "openai_responses",
      model: "gpt-test",
      max_input_tokens: 16000,
      max_output_tokens: 3000
    });
    expect(missingPrice.ok).toBe(false);

    // Register price: $10/1M input (10_000 micro/1k), $20/1M output (20_000 micro/1k)
    ledger.registerPrice("openai_responses", "gpt-test", {
      input_microusd_per_1k: 10_000,
      output_microusd_per_1k: 20_000
    });

    // Reserve 16k in + 3k out = 160_000 + 60_000 = 220_000 micro-USD
    const r2 = ledger.reserve({
      reservation_id: "r2",
      utc_day: day,
      provider: "openai_responses",
      model: "gpt-test",
      max_input_tokens: 16000,
      max_output_tokens: 3000
    });
    expect(r2.ok).toBe(true);
    expect(ledger.getDailyTotals(day).held_microusd).toBe(220_000);

    // Settle actual usage (2k in + 1k out = 40_000) -> refunds unused 180_000
    ledger.settle({
      reservation_id: "r2",
      model: "gpt-test",
      actual_input_tokens: 2000,
      actual_output_tokens: 1000
    });
    expect(ledger.getDailyTotals(day).held_microusd).toBe(0);
    expect(ledger.getDailyTotals(day).spent_microusd).toBe(40_000);

    // Timeout with unknown usage treats full reservation as spent
    const r3 = ledger.reserve({
      reservation_id: "r3",
      utc_day: day,
      provider: "openai_responses",
      model: "gpt-test",
      max_input_tokens: 16000,
      max_output_tokens: 3000
    });
    expect(r3.ok).toBe(true);
    ledger.settle({ reservation_id: "r3", unknown_usage_timeout: true });
    expect(ledger.getDailyTotals(day).spent_microusd).toBe(260_000);

    // Exceeding daily ceiling is denied
    const r4 = ledger.reserve({
      reservation_id: "r4",
      utc_day: day,
      provider: "openai_responses",
      model: "gpt-test",
      max_input_tokens: 100_000,
      max_output_tokens: 10_000
    });
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.reason).toBe("DAILY_AI_BUDGET_EXCEEDED");
    }
  });

  it("01.4b–01.4d: runs isolated codex_cli/claude_cli subprocesses with empty cwd, temp HOME, scrubbed env, and enforces 16k input token cap", async () => {
    const snapshot = loadLocalSkillSnapshot({ dir: "tests/fixtures/skills/docs-only" });
    const scanRes = scanSnapshot(snapshot, { mode: "fixture" });
    const bundle = buildEvidenceBundle({ snapshot, engines: scanRes.engines, findings: scanRes.findings });

    // Without sandboxVerified, CLI adapters fail closed even if toolsVerifiedDisabled=true
    const unverifiedSandbox = await reviewEvidence(bundle, {
      provider: "codex_cli",
      apiKey: "test-key",
      toolsVerifiedDisabled: true
    });
    expect(unverifiedSandbox.status).toBe("skipped");
    expect(unverifiedSandbox.reason).toBe("cli_sandbox_unverified_fallback_required");

    // Without cliRunner, even verified tools-disabled + sandbox must NOT silently fall through to fixture text
    const unconfigured = await reviewEvidence(bundle, {
      provider: "codex_cli",
      apiKey: "test-key",
      toolsVerifiedDisabled: true,
      sandboxVerified: true
    });
    expect(unconfigured.status).toBe("skipped");
    expect(unconfigured.reason).toBe("cli_runner_unconfigured_fallback_required");

    let capturedReq: CliSubprocessRequest | undefined;
    const fakeCliRunner: CliSubprocessRunner = {
      async run(req) {
        capturedReq = req;
        return {
          stdout: JSON.stringify({
            status: "ok",
            summary: "Đánh giá tĩnh hợp lệ qua codex_cli.",
            evidence_ids: ["ev_meta_scope"],
            limitations: ["Static only"]
          }),
          stderr: "",
          exit_code: 0,
          timed_out: false
        };
      }
    };

    const okCli = await reviewEvidence(bundle, {
      provider: "codex_cli",
      model: "codex-test",
      apiKey: "test-gateway-key",
      gatewayUrl: "https://gateway.soirepo.internal/v1",
      allowedGatewayOrigins: ["https://gateway.soirepo.internal"],
      toolsVerifiedDisabled: true,
      sandboxVerified: true,
      cliRunner: fakeCliRunner
    });
    expect(okCli.status).toBe("ok");
    expect(capturedReq).toBeDefined();
    expect(capturedReq!.env.HOME).toContain("soirepo-cli-home-");
    expect(capturedReq!.cwd).toContain("soirepo-cli-work-");
    expect(Object.keys(capturedReq!.env).sort()).toEqual(["HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "PATH"]);
    expect(capturedReq!.args).toContain("--disable-tools");

    // Token input ceiling enforcement on HTTP providers
    const tooLarge = await reviewEvidence(bundle, {
      provider: "openai_responses",
      apiKey: "test-key",
      maxInputTokens: 10,
      transport: {
        async send() {
          throw new Error("should not call transport when input exceeds token cap");
        }
      }
    });
    expect(tooLarge.status).toBe("failed");
    expect(tooLarge.reason).toBe("PROVIDER_INPUT_TOKEN_LIMIT_EXCEEDED");
  });

  it("01.4e: persists AI review and separate video sub-budgets in D1 budgets/budget_buckets tables", () => {
    const d1 = new LocalD1Ledger(":memory:");
    try {
      const ledger = new D1AiBudgetLedger(d1.db, { dailyCeilingUsd: 5, videoSubBudgetUsd: 1 });
      ledger.registerPrice("openai_responses", "gpt-test", {
        input_microusd_per_1k: 50_000,
        output_microusd_per_1k: 50_000
      });

      const v1 = ledger.reserve({
        reservation_id: "vid_1",
        utc_day: "2026-12-27",
        provider: "openai_responses",
        bucket: "video",
        model: "gpt-test",
        max_input_tokens: 10_000,
        max_output_tokens: 6_000
      }); // 800_000 microUSD <= 1_000_000 video ceiling
      expect(v1.ok).toBe(true);

      const v2 = ledger.reserve({
        reservation_id: "vid_2",
        utc_day: "2026-12-27",
        provider: "openai_responses",
        bucket: "video",
        model: "gpt-test",
        max_input_tokens: 10_000,
        max_output_tokens: 2_000
      }); // +600_000 exceeds 1_000_000 video ceiling even though total ceiling is 5_000_000
      expect(v2.ok).toBe(false);
      if (!v2.ok) expect(v2.reason).toBe("DAILY_VIDEO_SUBBUDGET_EXCEEDED");

      // Review bucket still has remaining room under the $5 total ceiling
      const r1 = ledger.reserve({
        reservation_id: "rev_1",
        utc_day: "2026-12-27",
        provider: "openai_responses",
        bucket: "review",
        model: "gpt-test",
        max_input_tokens: 10_000,
        max_output_tokens: 2_000
      });
      expect(r1.ok).toBe(true);

      ledger.settle({ reservation_id: "vid_1", actual_input_tokens: 2000, actual_output_tokens: 1000 });
      expect(ledger.getDailyTotals("2026-12-27", "video").spent_microusd).toBe(150_000);
      expect(ledger.getDailyTotals("2026-12-27", "video").held_microusd).toBe(0);
    } finally {
      d1.close();
    }
  });
});
