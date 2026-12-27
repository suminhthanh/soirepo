# Operational metrics

Metrics use generated labels rather than repository URLs, usernames, Telegram
identifiers, prompts, or raw source. The initial dashboard records webhook ACK
latency, queue age, lease recovery, dead letters, fetch and scanner duration,
AI incomplete rate, cost reservations, cache hits, report corrections,
suppression events, and video backlog.

P50 and P95 are calculated over at least 100 staging fixture runs. Alerts cover
canary leakage, stale badges, missing runners, queue growth, provider budget,
and publication conflicts. A kill switch exists for intake, AI, publishing,
media, watchers, and each execution pool.

