# Privacy, Terms, Methodology, Takedown & AI Disclosure (Drafts)

> **Release Gate Notice (R1–R4)**: These draft policies establish technical structure for local/staging testing. Before public beta, the project owner must fill in verified legal operator identity, contact channels, and complete legal review (including Vietnam Law 91/2025/QH15, Decree 356/2025/ND-CP, AI Law, and Decree 142/2026/ND-CP where applicable).

## Data Minimization & Retention (R3)
- Raw Telegram updates are processed in memory only and never logged or committed to Git.
- Telegram user IDs are converted to versioned HMAC pseudonyms for quota enforcement; delivery contact references are encrypted separately and purged after delivery (+24h) or failure (+72h).
- Chat messages are never sent to LLMs, used as training data, or exported to public registries.
- Users may inspect (`/privacy`), revoke consent (`/revoke`), or request deletion (`/delete`) in DM; deletion writes a tombstone to prevent restoration from backups.

## Methodology & Disclaimer (R4a)
- SoiRepo performs deterministic static analysis and evidence-bounded AI explanation at a pinned Git commit SHA.
- Scores are static screening indicators, never a "Safe", "Certified", or "100%" guarantee.
- Missing required engines, skipped files, or invalid AI citations result in `INCOMPLETE` with `score: null`.

## Takedown & Appeals (R4c)
- Ticket lifecycle: `received -> triage -> restricted -> reviewed -> corrected|withdrawn|reinstated -> closed`.
- Suppression checks run independently of static site builds and caches; suppressed items return HTTP `410 Gone` and are excluded from search shards, APIs, badges, and rebuilds.

## AI Disclosure (R2d)
- AI is used to summarize redacted static evidence only. AI never decides verdicts or publication rights.
