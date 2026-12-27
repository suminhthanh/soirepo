const SAFE_RELATIVE_PATH_PATTERN = "^(?:\\.|(?!\\/)(?!.*(?:^|\\/)\\.\\.(?:\\/|$))[^\\\\?#\\u0000-\\u001f\\u007f]+)$";

const githubBaseTargetProperties = {
  repository_id: { type: "string", minLength: 1, maxLength: 64 },
  repository: { type: "string", pattern: "^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$", maxLength: 200 },
  commit: { type: "string", pattern: "^[a-f0-9]{40}$" },
  path: { type: "string", minLength: 1, maxLength: 512, pattern: SAFE_RELATIVE_PATH_PATTERN },
  scope_id: { type: "string", pattern: "^[a-f0-9]{16,64}$" }
} as const;

export const targetV1Schema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "repository_id", "repository", "commit", "path"],
      properties: {
        type: { const: "skill" },
        ...githubBaseTargetProperties
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "repository_id", "repository", "commit", "path"],
      properties: {
        type: { const: "repository" },
        ...githubBaseTargetProperties
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "repository_id", "repository", "commit", "path"],
      properties: {
        type: { const: "mcp" },
        ...githubBaseTargetProperties
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "plugin_kind", "repository_id", "repository", "commit", "path"],
      properties: {
        type: { const: "plugin" },
        plugin_kind: { enum: ["claude_code", "codex", "cursor_rules", "agent_workflow"] },
        ...githubBaseTargetProperties
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "repository_id",
        "repository",
        "pr_number",
        "base_commit",
        "head_commit",
        "path",
        "diff_fingerprint"
      ],
      properties: {
        type: { const: "pull_request" },
        repository_id: { type: "string", minLength: 1, maxLength: 64 },
        repository: { type: "string", pattern: "^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$", maxLength: 200 },
        pr_number: { type: "integer", minimum: 1 },
        base_commit: { type: "string", pattern: "^[a-f0-9]{40}$" },
        head_commit: { type: "string", pattern: "^[a-f0-9]{40}$" },
        path: { type: "string", minLength: 1, maxLength: 512, pattern: SAFE_RELATIVE_PATH_PATTERN },
        diff_fingerprint: { type: "string", pattern: "^[a-f0-9]{16,64}$" },
        scope_id: { type: "string", pattern: "^[a-f0-9]{16,64}$" }
      }
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "ecosystem", "registry", "canonical_name", "version", "digest"],
      properties: {
        type: { const: "package" },
        ecosystem: { enum: ["npm", "pypi", "oci"] },
        registry: { type: "string", minLength: 1, maxLength: 128 },
        canonical_name: { type: "string", minLength: 1, maxLength: 256 },
        version: { type: "string", minLength: 1, maxLength: 128 },
        digest: { type: "string", pattern: "^(sha256|sha512):[a-f0-9]{32,128}$" },
        scope_id: { type: "string", pattern: "^[a-f0-9]{16,64}$" }
      }
    }
  ]
} as const;

const ENGINE_ID_ENUM = [
  "skillspector",
  "cisco",
  "repo-inventory",
  "mcp-static",
  "syft",
  "osv-scanner",
  "grype",
  "scorecard"
] as const;

export const publicReportV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/public-report-v1.schema.json",
  title: "PublicReportV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "report_id",
    "target",
    "created_at",
    "policy",
    "coverage",
    "engines",
    "review",
    "findings",
    "score",
    "verdict",
    "limitations",
    "license"
  ],
  properties: {
    schema_version: { const: "1.0" },
    report_id: { type: "string", pattern: "^r_[a-zA-Z0-9_-]{4,64}$" },
    fixture: { type: "boolean" },
    target: targetV1Schema,
    created_at: { type: "string", format: "date-time", maxLength: 64 },
    policy: { type: "string", minLength: 1, maxLength: 64 },
    policy_version: { type: "string", minLength: 1, maxLength: 32 },
    profile_calibrated: { type: "boolean" },
    analysis_key: { type: "string", pattern: "^[a-f0-9]{16,64}$" },
    snapshot_hash: { type: "string", pattern: "^[a-f0-9]{16,64}$" },
    evidence_hash: { type: "string", pattern: "^[a-f0-9]{16,64}$" },
    coverage: {
      type: "object",
      additionalProperties: false,
      required: ["total", "checked", "skipped", "complete"],
      properties: {
        total: { type: "integer", minimum: 0, maximum: 100000 },
        checked: { type: "integer", minimum: 0, maximum: 100000 },
        skipped: { type: "integer", minimum: 0, maximum: 100000 },
        complete: { type: "boolean" },
        skipped_reasons: {
          type: "array",
          maxItems: 50,
          items: { type: "string", maxLength: 256 }
        },
        missing_essential: {
          type: "array",
          maxItems: 50,
          items: { type: "string", maxLength: 256 }
        }
      }
    },
    engines: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "version", "status"],
        properties: {
          id: { enum: ENGINE_ID_ENUM },
          version: { type: "string", minLength: 1, maxLength: 64 },
          ruleset: { type: "string", maxLength: 64 },
          digest: { type: "string", maxLength: 128 },
          status: { enum: ["ok", "partial", "failed", "timeout", "skipped"] },
          files_considered: { type: "integer", minimum: 0, maximum: 100000 },
          files_checked: { type: "integer", minimum: 0, maximum: 100000 },
          files_skipped: { type: "integer", minimum: 0, maximum: 100000 },
          issue_count: { type: "integer", minimum: 0, maximum: 100000 },
          reasons: {
            type: "array",
            maxItems: 20,
            items: { type: "string", maxLength: 256 }
          }
        }
      }
    },
    review: {
      type: "object",
      additionalProperties: false,
      required: ["status"],
      properties: {
        status: { enum: ["ok", "skipped", "failed"] },
        reason: { type: "string", maxLength: 256 },
        locale: { enum: ["vi", "en"] },
        model_revision: { type: "string", maxLength: 128 },
        summary: { type: "string", maxLength: 2000 },
        capabilities: {
          type: "array",
          maxItems: 30,
          items: { type: "string", maxLength: 256 }
        },
        inferred_permissions: {
          type: "array",
          maxItems: 30,
          items: { type: "string", maxLength: 256 }
        },
        explanation: { type: "string", maxLength: 4000 },
        evidence_ids: {
          type: "array",
          maxItems: 100,
          items: { type: "string", maxLength: 128 }
        },
        limitations: {
          type: "array",
          maxItems: 30,
          items: { type: "string", maxLength: 512 }
        },
        recommendations: {
          type: "array",
          maxItems: 30,
          items: { type: "string", maxLength: 512 }
        },
        uncertainty: {
          type: "array",
          maxItems: 30,
          items: { type: "string", maxLength: 512 }
        }
      }
    },
    findings: {
      type: "array",
      maxItems: 500,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "finding_id",
          "category",
          "severity",
          "confidence",
          "rule_id",
          "file",
          "evidence_summary",
          "engines",
          "recommended_action"
        ],
        properties: {
          finding_id: { type: "string", minLength: 1, maxLength: 128 },
          category: {
            enum: [
              "data_exfiltration",
              "credential_access",
              "prompt_injection",
              "command_execution",
              "supply_chain",
              "file_system",
              "network",
              "obfuscation",
              "permission_transparency"
            ]
          },
          severity: { enum: ["info", "low", "medium", "high", "critical"] },
          confidence: { enum: ["low", "medium", "high"] },
          rule_id: { type: "string", minLength: 1, maxLength: 128 },
          file: { type: "string", minLength: 1, maxLength: 512, pattern: SAFE_RELATIVE_PATH_PATTERN },
          lines: {
            type: "object",
            additionalProperties: false,
            required: ["start", "end"],
            properties: {
              start: { type: "integer", minimum: 1 },
              end: { type: "integer", minimum: 1 }
            }
          },
          evidence_summary: { type: "string", minLength: 1, maxLength: 1000 },
          engines: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { enum: ENGINE_ID_ENUM }
          },
          recommended_action: { type: "string", minLength: 1, maxLength: 512 },
          permalink: {
            type: "string",
            maxLength: 512,
            pattern: "^https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/blob/[a-f0-9]{40}/[^\\s?#\\\\]+(?:#L\\d+(?:-L\\d+)?)?$"
          }
        }
      }
    },
    score: {
      oneOf: [
        { type: "null" },
        { type: "integer", minimum: 0, maximum: 100 }
      ]
    },
    verdict: {
      enum: ["LOW_RISK", "CAUTION", "REVIEW", "HIGH_RISK", "INCOMPLETE", "BLOCKED"]
    },
    score_override: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["raw_score", "capped_score", "reason", "rule"],
          properties: {
            raw_score: { type: "integer", minimum: 0, maximum: 100 },
            capped_score: { type: "integer", minimum: 0, maximum: 100 },
            reason: { type: "string", maxLength: 512 },
            rule: { type: "string", maxLength: 128 }
          }
        }
      ]
    },
    limitations: {
      type: "array",
      maxItems: 50,
      items: { type: "string", maxLength: 512 }
    },
    license: {
      type: "object",
      additionalProperties: false,
      required: ["spdx", "redistribution_allowed"],
      properties: {
        spdx: { type: "string", minLength: 1, maxLength: 128 },
        redistribution_allowed: { type: "boolean" },
        basis: { type: "string", maxLength: 256 }
      }
    }
  }
} as const;

export const internalRawReportV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/internal-raw-report-v1.schema.json",
  title: "InternalRawReportV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "domain_id",
    "request_id",
    "work_id",
    "attempt_id",
    "public_report",
    "raw_engine_metrics",
    "redactions_applied"
  ],
  properties: {
    schema_version: { const: "1.0" },
    domain_id: { type: "string", minLength: 1, maxLength: 64 },
    request_id: { type: "string", minLength: 1, maxLength: 128 },
    work_id: { type: "string", minLength: 1, maxLength: 128 },
    attempt_id: { type: "string", minLength: 1, maxLength: 128 },
    public_report: publicReportV1Schema,
    raw_engine_metrics: {
      type: "object",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["duration_ms", "exit_code"],
        properties: {
          duration_ms: { type: "integer", minimum: 0 },
          exit_code: { type: "integer" }
        }
      }
    },
    redactions_applied: { type: "integer", minimum: 0 }
  }
} as const;

export const rightsDecisionV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/rights-decision-v1.schema.json",
  title: "RightsDecisionV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "origin",
    "commit",
    "evidence_ref",
    "basis",
    "policy_version",
    "reviewer",
    "reviewed_at",
    "expires_at",
    "decisions"
  ],
  properties: {
    schema_version: { const: "1.0" },
    origin: { type: "string", minLength: 1, maxLength: 512 },
    commit: { type: "string", pattern: "^([a-f0-9]{40}|(sha256|sha512):[a-f0-9]{32,128})$" },
    evidence_ref: { type: "string", minLength: 1, maxLength: 256 },
    basis: { type: "string", minLength: 1, maxLength: 512 },
    policy_version: { type: "string", minLength: 1, maxLength: 64 },
    reviewer: { type: "string", minLength: 1, maxLength: 128 },
    reviewed_at: { type: "string", format: "date-time" },
    expires_at: { oneOf: [{ type: "null" }, { type: "string", format: "date-time" }] },
    decisions: {
      type: "object",
      additionalProperties: false,
      required: [
        "fetch_process",
        "external_ai",
        "quote",
        "source_redistribution",
        "screenshot",
        "logo",
        "narration",
        "media_publication",
        "report_publication",
        "downstream_license"
      ],
      properties: {
        fetch_process: { enum: ["allow", "hold", "deny"] },
        external_ai: { enum: ["allow", "hold", "deny"] },
        quote: { enum: ["allow", "hold", "deny"] },
        source_redistribution: { enum: ["allow", "hold", "deny"] },
        screenshot: { enum: ["allow", "hold", "deny"] },
        logo: { enum: ["allow", "hold", "deny"] },
        narration: { enum: ["allow", "hold", "deny"] },
        media_publication: { enum: ["allow", "hold", "deny"] },
        report_publication: { enum: ["allow", "hold", "deny"] },
        downstream_license: { enum: ["allow", "hold", "deny"] }
      }
    }
  }
} as const;

export const executionRequestV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/execution-request-v1.schema.json",
  title: "ExecutionRequestV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "job_id",
    "purpose",
    "trusted_manifest_ref",
    "immutable_digest",
    "image_digest",
    "policy_digest",
    "resource_class",
    "deadline"
  ],
  properties: {
    schema_version: { const: "1.0" },
    job_id: { type: "string", pattern: "^[a-zA-Z0-9_-]{4,128}$" },
    purpose: {
      enum: [
        "ci_checks",
        "registry_validate",
        "registry_reverify",
        "service_scan",
        "service_ai_review",
        "video_render",
        "docs_build"
      ]
    },
    trusted_manifest_ref: { type: "string", minLength: 1, maxLength: 256 },
    immutable_digest: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    image_digest: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    policy_digest: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    resource_class: { enum: ["small", "medium", "large"] },
    deadline: { type: "string", format: "date-time" }
  }
} as const;

export const executionResultV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/execution-result-v1.schema.json",
  title: "ExecutionResultV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "job_id",
    "generation",
    "outcome",
    "attempts",
    "metrics",
    "report_refs",
    "digests",
    "coverage",
    "error_code"
  ],
  properties: {
    schema_version: { const: "1.0" },
    job_id: { type: "string", pattern: "^[a-zA-Z0-9_-]{4,128}$" },
    generation: { type: "integer", minimum: 1 },
    outcome: { enum: ["ok", "incomplete", "failed", "timeout", "rejected"] },
    attempts: { type: "integer", minimum: 1, maximum: 20 },
    metrics: {
      type: "object",
      additionalProperties: false,
      required: ["duration_ms"],
      properties: {
        duration_ms: { type: "integer", minimum: 0 },
        peak_memory_mb: { type: "integer", minimum: 0 }
      }
    },
    report_refs: {
      type: "array",
      maxItems: 100,
      items: { type: "string", maxLength: 256 }
    },
    digests: {
      type: "object",
      additionalProperties: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" }
    },
    coverage: publicReportV1Schema.properties.coverage,
    error_code: { oneOf: [{ type: "null" }, { type: "string", maxLength: 64 }] }
  }
} as const;

export const videoBriefV1Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://soirepo.dev/schemas/video-brief-v1.schema.json",
  title: "VideoBriefV1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "report_id",
    "report_revision",
    "locale",
    "aspect_ratio",
    "ai_disclosure_label",
    "source_repository",
    "source_ref",
    "report_url_path",
    "scenes"
  ],
  properties: {
    schema_version: { const: "1.0" },
    report_id: { type: "string", pattern: "^r_[a-zA-Z0-9_-]{4,64}$" },
    report_revision: { type: "integer", minimum: 1 },
    locale: { enum: ["vi", "en"] },
    aspect_ratio: { enum: ["9:16", "16:9"] },
    ai_disclosure_label: { type: "string", minLength: 5, maxLength: 120 },
    source_repository: { type: "string", minLength: 1, maxLength: 256 },
    source_ref: { type: "string", pattern: "^([a-f0-9]{40}|(sha256|sha512):[a-f0-9]{32,128})$", maxLength: 140 },
    report_url_path: { type: "string", pattern: "^/r/r_[a-zA-Z0-9_-]{4,64}$" },
    scenes: {
      type: "array",
      minItems: 6,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "scene_id",
          "start_ms",
          "end_ms",
          "caption",
          "narration",
          "evidence_ids",
          "graphic_type"
        ],
        properties: {
          scene_id: { type: "string", minLength: 1, maxLength: 64 },
          start_ms: { type: "integer", minimum: 0, maximum: 63000 },
          end_ms: { type: "integer", minimum: 1000, maximum: 63000 },
          caption: { type: "string", minLength: 1, maxLength: 240 },
          narration: { type: "string", minLength: 1, maxLength: 400 },
          evidence_ids: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 128 }
          },
          graphic_type: {
            enum: [
              "title_card",
              "scope_overview",
              "capability_list",
              "architecture_diagram",
              "security_summary",
              "neutral_outro"
            ]
          }
        }
      }
    }
  }
} as const;
