import {
  validateExecutionRequest,
  validateExecutionResult,
  type ExecutionPurpose,
  type ExecutionRequestV1,
  type ExecutionResultV1,
  type ExecutorDriverName
} from "@soirepo/contracts";

export interface RoutingPolicyConfig {
  registryExecutor: ExecutorDriverName;
  serviceExecutor: "external";
  allowUpstreamScanInActions: boolean;
}

export interface RoutingDecision {
  allowed: boolean;
  driver: ExecutorDriverName;
  reason: string;
}

const SERVICE_PURPOSES = new Set<ExecutionPurpose>([
  "service_scan",
  "service_ai_review",
  "video_render"
]);

const CI_SAFE_PURPOSES = new Set<ExecutionPurpose>([
  "ci_checks",
  "registry_validate",
  "docs_build"
]);

/**
 * Deny-by-default routing matrix enforcing 03.2:
 * - On-demand service scans, AI reviews, and video renders MUST run on `external` only (never GitHub Actions).
 * - Registry upstream re-verification on GitHub Actions is disabled by default (`allowUpstreamScanInActions=false`).
 */
export function evaluateRoutingPolicy(
  purpose: ExecutionPurpose,
  requestedDriver: ExecutorDriverName,
  config: RoutingPolicyConfig
): RoutingDecision {
  if (SERVICE_PURPOSES.has(purpose)) {
    if (requestedDriver !== "external") {
      return {
        allowed: false,
        driver: requestedDriver,
        reason: `DENY_BY_DEFAULT: purpose ${purpose} is forbidden on ${requestedDriver}; must run on external worker`
      };
    }
    return { allowed: true, driver: "external", reason: "ALLOWED_EXTERNAL_SERVICE" };
  }

  if (purpose === "registry_reverify") {
    if (requestedDriver === "external") {
      return { allowed: true, driver: "external", reason: "ALLOWED_EXTERNAL_REVERIFY" };
    }
    if (!config.allowUpstreamScanInActions) {
      return {
        allowed: false,
        driver: requestedDriver,
        reason: "DENY_BY_DEFAULT: ALLOW_UPSTREAM_SCAN_IN_ACTIONS is false"
      };
    }
    return { allowed: true, driver: requestedDriver, reason: "ALLOWED_CONFIGURED_REVERIFY" };
  }

  if (CI_SAFE_PURPOSES.has(purpose)) {
    return { allowed: true, driver: requestedDriver, reason: "ALLOWED_CI_OR_REGISTRY_CHECK" };
  }

  return { allowed: false, driver: requestedDriver, reason: "UNKNOWN_PURPOSE_DENIED" };
}

export interface ExecutorDriver {
  readonly name: ExecutorDriverName;
  readonly targetRepository: string;
  execute(req: ExecutionRequestV1): Promise<ExecutionResultV1>;
}

export function createFixtureExecutorDriver(
  name: ExecutorDriverName,
  targetRepository: string
): ExecutorDriver {
  return {
    name,
    targetRepository,
    async execute(req: ExecutionRequestV1): Promise<ExecutionResultV1> {
      const check = validateExecutionRequest(req);
      if (!check.valid) {
        throw new Error(`INVALID_EXECUTION_REQUEST: ${check.errors.join("; ")}`);
      }
      const res: ExecutionResultV1 = {
        schema_version: "1.0",
        job_id: req.job_id,
        generation: 1,
        outcome: "ok",
        attempts: 1,
        metrics: { duration_ms: name === "external" ? 110 : name === "self-hosted" ? 95 : 140 },
        report_refs: [`registry/skills/100/sc_demo/reports/${"a".repeat(40)}/r_demo_0001.json`],
        digests: {
          "r_demo_0001": req.immutable_digest
        },
        coverage: { total: 2, checked: 2, skipped: 0, complete: true },
        error_code: null
      };
      const outCheck = validateExecutionResult(res);
      if (!outCheck.valid) {
        throw new Error(`INVALID_EXECUTION_RESULT: ${outCheck.errors.join("; ")}`);
      }
      return res;
    }
  };
}

/**
 * Verifies equivalence across github-hosted, self-hosted, and external drivers
 * ignoring run timing/metrics (03.2b).
 */
export function areDriverResultsEquivalent(a: ExecutionResultV1, b: ExecutionResultV1): boolean {
  return (
    a.outcome === b.outcome &&
    JSON.stringify(a.report_refs) === JSON.stringify(b.report_refs) &&
    JSON.stringify(a.digests) === JSON.stringify(b.digests) &&
    JSON.stringify(a.coverage) === JSON.stringify(b.coverage) &&
    a.error_code === b.error_code
  );
}
