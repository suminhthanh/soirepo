# Self-Hosted JIT Runner Lifecycle & Cleanup Contract (03.4a–03.4e)

## Isolation & Registration
- Single-use ephemeral VM per job registered via GitHub Actions JIT token on the **private** `suminhthanh/soirepo-infra` repository only.
- Public repository fork PRs have zero route to self-hosted runners.
- Block internal metadata endpoints (`169.254.169.254`), host secrets, and inter-VM lateral movement.
- Scale to 0 when idle; cap by CPU/RAM/disk/IP/cost ceilings.

## External Watchdog & Cleanup (03.4b)
- JIT deregistration does NOT guarantee VM destruction.
- External controller tracks `owner/run/attempt` labels on every VM and volume, terminating orphaned instances/volumes after TTL + 1 sweep even on cancel, heartbeat loss, or power failure.
- Workspace created via `mktemp` under `$RUNNER_TEMP` (never concatenating untrusted URLs). Never run host-wide `docker system prune` on shared nodes.

## Mode Switch & Rollback Runbook (03.4d)
1. Pause new batch dispatches and drain/invalidate in-flight attempts.
2. Confirm no concurrent publisher is active.
3. Switch `REGISTRY_EXECUTOR` (`github-hosted` | `self-hosted` | `external`).
4. Run 1 canary with pinned digest and compare normalized findings/coverage/verdict/score against golden.
5. Roll out 10% -> 100%. On drift, isolation error, or queue spike, lock driver and revert to `external` while preserving already-published `report_id`s.
