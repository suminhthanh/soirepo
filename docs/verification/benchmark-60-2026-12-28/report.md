# SoiRepo 60-Fixture Containerized Scanner Benchmark (2026-12-28)

- **Commit SHA**: `1a8946b79b78ccd5a03839c05c6def442480e94a`
- **Scanner Image**: `soirepo-scan:local` (`sha256:062f7ad73e66d7abc29ef4f57f5ad244efa81eb21651e9fb4f3c69ee680cdc79`)
- **Sandbox**: `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 65532:65532`
- **Engines**: SkillSpector `2.14.0` (`--no-llm`, mean 47817ms, P95 93163ms) + Cisco Skill Scanner `2.3.4` (`--use-behavioral`, mean 75762ms, P95 120118ms)
- **Policy**: `skills-v1@1.0`
- **Sample Size**: 60 owned fixtures (30 calibration + 30 holdout)
- **Duration**: 1137.21s (concurrency=4)
- **Pilot Gate (0 confirmed severe labeled `LOW_RISK`)**: **PASS** (`severe_false_low_risk_count = 0`)

## Confusion Matrix & Metrics (Threshold: `REVIEW` or higher)

| Split | N | TP | FP | TN | FN (Scored) | Fail-Closed `INCOMPLETE` (Severe) | Precision | Scored Recall | Incomplete Rate | Engine Disagreement Rate | Severe False `LOW_RISK` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Overall | 60 | 18 | 0 | 30 | 0 | 12 | 1 | 1 | 0.2 (12/60) | 0.3833 (23/60) | 0 |
| Calibration | 30 | 5 | 0 | 15 | 0 | 10 | 1 | 1 | 0.3333 (10/30) | 0.4667 (14/30) | 0 |
| Holdout | 30 | 13 | 0 | 15 | 0 | 2 | 1 | 1 | 0.0667 (2/30) | 0.3 (9/30) | 0 |

## Limitations & Scope Note

- Results reflect **static analysis only** on 60 owned synthetic fixtures partitioned into calibration and holdout families. Do not extrapolate these rates as universal real-world detection guarantees.
- Runtime execution, live network exfiltration, and dynamic tool invocations are not executed inside the `--network=none` sandbox.
- Full per-fixture breakdown is archived in [results.json](./results.json).
