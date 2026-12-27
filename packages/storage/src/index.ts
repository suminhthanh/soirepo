import { sha256Hex, type VideoProvenanceV1 } from "@soirepo/contracts";
import { AI_DISCLOSURE_MARKER } from "@soirepo/video";

export type StorageDriverKind = "github_release" | "r2" | "s3" | "minio";

export const MAX_GITHUB_RELEASE_FILES = 1000;
export const MAX_GITHUB_RELEASE_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export interface PutVerifiedInput {
  domain_id?: string;
  key: string; // e.g. "<report-id>-<video-key-prefix>-vi-9x16.mp4"
  targetRepository: string; // must match allowlisted destination (e.g. suminhthanh/soirepo)
  releaseTag?: string; // required for github_release, from release manifest
  immutableRelease?: boolean;
  requiresWithdrawableMedia?: boolean;
  bytes: Buffer;
  expectedSha256: string;
  contentType: "video/mp4" | "text/vtt" | "application/json";
  sidecarCount?: number; // counted against GitHub Releases 1,000-file cap
  provenance: VideoProvenanceV1;
  expectedBinding: {
    report_id: string;
    video_key: string;
    source_commit_or_digest: string;
    renderer?: "lumreels" | "explainer-video";
  };
  simulateTranscodeStripMarker?: boolean; // test hook for T20
}

export interface PutVerifiedResult {
  ok: boolean;
  noop?: boolean;
  reason?: string;
  url?: string;
  sha256?: string;
  storage_driver: StorageDriverKind;
  published_at?: string;
}

export interface WithdrawResult {
  ok: boolean;
  state: "withdrawn" | "escalated_immutable";
  playback_blocked: boolean;
  cdn_purged: boolean;
  reason: string;
  recorded_at: string;
}

export interface StorageDriver {
  readonly driverKind: StorageDriverKind;
  putVerified(input: PutVerifiedInput): Promise<PutVerifiedResult>;
  getURL(key: string, domainId?: string): string | null;
  withdraw(key: string, internalReason: string, now?: Date, domainId?: string): Promise<WithdrawResult>;
}

interface StoredObject {
  key: string;
  bytes: Buffer;
  sha256: string;
  url: string;
  immutable: boolean;
  withdrawn: boolean;
  withdrawn_reason?: string;
  published_at: string;
  provenance: VideoProvenanceV1;
}

/**
 * 05.3a–05.3d & T20: Local/emulator-backed StorageDriver implementing github_release, r2, s3, minio.
 * - Allowlists destination repo (suminhthanh/soirepo) and forbids --clobber overwrites.
 * - Verifies post-upload read-back byte hash AND embedded AI disclosure marker for MP4s.
 * - Enforces GitHub Releases 1,000-file cap (including sidecars) and immutable-release guard.
 * - `withdraw` immediately blocks playback, purges CDN, prevents in-flight re-publish, and escalates immutable assets.
 */
export class LocalEmulatedStorageDriver implements StorageDriver {
  readonly driverKind: StorageDriverKind;
  private readonly allowedRepository: string;
  private readonly allowedReleaseTags: Set<string>;
  private readonly baseUrl: string;
  private readonly objects = new Map<string, StoredObject>();
  private readonly withdrawnKeys = new Set<string>();
  private readonly releaseFileCounts = new Map<string, number>();
  private readonly cdnPurgeLog: Array<{ key: string; purged_at: string }> = [];

  constructor(options: {
    driverKind: StorageDriverKind;
    allowedRepository?: string;
    allowedReleaseTags?: string[];
    baseUrl?: string;
  }) {
    this.driverKind = options.driverKind;
    this.allowedRepository = options.allowedRepository ?? "suminhthanh/soirepo";
    this.allowedReleaseTags = new Set(options.allowedReleaseTags ?? []);
    this.baseUrl = (options.baseUrl ?? `https://storage.local/${options.driverKind}`).replace(/\/$/, "");
  }

  getCdnPurgeLog(): Array<{ key: string; purged_at: string }> {
    return [...this.cdnPurgeLog];
  }

  async putVerified(input: PutVerifiedInput): Promise<PutVerifiedResult> {
    const domainId = input.domain_id ?? "public";
    const partitionedKey = `${domainId}:${input.key}`;

    // 1. Safe filename check (no traversal) & tenant isolation for GitHub Releases
    if (!/^[a-zA-Z0-9._-]{4,160}$/.test(input.key)) {
      return { ok: false, reason: "INVALID_STORAGE_KEY", storage_driver: this.driverKind };
    }
    if (this.driverKind === "github_release" && domainId !== "public") {
      return { ok: false, reason: "PRIVATE_TENANT_FORBIDDEN_ON_GITHUB_RELEASE", storage_driver: this.driverKind };
    }

    // 2. Destination repository allowlist (T20: block wrong owner/repo)
    if (input.targetRepository.toLowerCase() !== this.allowedRepository.toLowerCase()) {
      return {
        ok: false,
        reason: `DISALLOWED_TARGET_REPOSITORY:${input.targetRepository}`,
        storage_driver: this.driverKind
      };
    }

    // 2b. Bind provenance to key & expected report/video/source metadata (Finding 3)
    if (!input.key.startsWith(`${input.provenance.report_id}-`)) {
      return {
        ok: false,
        reason: "PROVENANCE_REPORT_KEY_MISMATCH",
        storage_driver: this.driverKind
      };
    }
    if (
      !input.provenance.ai_disclosure_embedded ||
      input.provenance.ai_disclosure_marker !== AI_DISCLOSURE_MARKER
    ) {
      return {
        ok: false,
        reason: "PROVENANCE_AI_DISCLOSURE_INVALID",
        storage_driver: this.driverKind
      };
    }
    if (
      !input.expectedBinding ||
      !input.expectedBinding.report_id ||
      !input.expectedBinding.video_key ||
      !input.expectedBinding.source_commit_or_digest
    ) {
      return { ok: false, reason: "MISSING_PROVENANCE_BINDING", storage_driver: this.driverKind };
    }
    if (input.provenance.report_id !== input.expectedBinding.report_id) {
      return { ok: false, reason: "PROVENANCE_REPORT_ID_MISMATCH", storage_driver: this.driverKind };
    }
    if (input.provenance.video_key !== input.expectedBinding.video_key) {
      return { ok: false, reason: "PROVENANCE_VIDEO_KEY_MISMATCH", storage_driver: this.driverKind };
    }
    if (input.provenance.source_commit_or_digest !== input.expectedBinding.source_commit_or_digest) {
      return { ok: false, reason: "PROVENANCE_SOURCE_REF_MISMATCH", storage_driver: this.driverKind };
    }
    if (input.expectedBinding.renderer && input.provenance.renderer !== input.expectedBinding.renderer) {
      return { ok: false, reason: "PROVENANCE_RENDERER_MISMATCH", storage_driver: this.driverKind };
    }

    // 3. Block re-publish of withdrawn key (05.3d)
    if (this.withdrawnKeys.has(partitionedKey)) {
      return {
        ok: false,
        reason: "KEY_WITHDRAWN_REPUBLISH_BLOCKED",
        storage_driver: this.driverKind
      };
    }

    // 4. GitHub Release specific constraints (05.3b–05.3c)
    if (this.driverKind === "github_release") {
      if (!input.releaseTag || (this.allowedReleaseTags.size > 0 && !this.allowedReleaseTags.has(input.releaseTag))) {
        return {
          ok: false,
          reason: "RELEASE_TAG_NOT_IN_MANIFEST",
          storage_driver: this.driverKind
        };
      }
      if (input.immutableRelease && input.requiresWithdrawableMedia !== false) {
        return {
          ok: false,
          reason: "IMMUTABLE_RELEASE_FORBIDDEN_FOR_WITHDRAWABLE_MEDIA",
          storage_driver: this.driverKind
        };
      }
      if (input.bytes.length > MAX_GITHUB_RELEASE_FILE_BYTES) {
        return {
          ok: false,
          reason: "FILE_EXCEEDS_2GIB_RELEASE_LIMIT",
          storage_driver: this.driverKind
        };
      }
      const existingCount = this.releaseFileCounts.get(input.releaseTag) ?? 0;
      const incomingFiles = 1 + (input.sidecarCount ?? 0);
      if (existingCount + incomingFiles > MAX_GITHUB_RELEASE_FILES) {
        return {
          ok: false,
          reason: "GITHUB_RELEASE_1000_FILE_LIMIT_EXCEEDED",
          storage_driver: this.driverKind
        };
      }
    }

    // 5. No-clobber check: identical digest is idempotent no-op, different digest is conflict
    const existing = this.objects.get(partitionedKey);
    if (existing) {
      if (existing.sha256 === input.expectedSha256) {
        return {
          ok: true,
          noop: true,
          url: existing.url,
          sha256: existing.sha256,
          storage_driver: this.driverKind,
          published_at: existing.published_at
        };
      }
      return {
        ok: false,
        reason: "CLOBBER_FORBIDDEN_DIGEST_CONFLICT",
        storage_driver: this.driverKind
      };
    }

    // 6. Simulated upload + read-back verification (T20: hash & AI disclosure marker must survive)
    const persistedBytes = input.simulateTranscodeStripMarker
      ? Buffer.from(input.bytes.toString("utf8").replace(AI_DISCLOSURE_MARKER, "STRIPPED"), "utf8")
      : Buffer.from(input.bytes);

    const readBackHash = sha256Hex(persistedBytes);
    if (readBackHash !== input.expectedSha256) {
      return {
        ok: false,
        reason: "READBACK_SHA256_MISMATCH",
        storage_driver: this.driverKind
      };
    }
    if (
      input.contentType === "video/mp4" &&
      !persistedBytes.includes(Buffer.from(AI_DISCLOSURE_MARKER, "utf8"))
    ) {
      return {
        ok: false,
        reason: "READBACK_AI_DISCLOSURE_MARKER_LOST",
        storage_driver: this.driverKind
      };
    }

    const publishedAt = new Date().toISOString();
    const url =
      this.driverKind === "github_release"
        ? `https://github.com/${this.allowedRepository}/releases/download/${input.releaseTag}/${input.key}`
        : `${this.baseUrl}/${domainId}/${input.key}`;

    this.objects.set(partitionedKey, {
      key: input.key,
      bytes: persistedBytes,
      sha256: readBackHash,
      url,
      immutable: input.immutableRelease === true,
      withdrawn: false,
      published_at: publishedAt,
      provenance: input.provenance
    });

    if (this.driverKind === "github_release" && input.releaseTag) {
      const prev = this.releaseFileCounts.get(input.releaseTag) ?? 0;
      this.releaseFileCounts.set(input.releaseTag, prev + 1 + (input.sidecarCount ?? 0));
    }

    return {
      ok: true,
      url,
      sha256: readBackHash,
      storage_driver: this.driverKind,
      published_at: publishedAt
    };
  }

  getURL(key: string, domainId = "public"): string | null {
    const partitionedKey = `${domainId}:${key}`;
    if (this.withdrawnKeys.has(partitionedKey)) return null;
    const obj = this.objects.get(partitionedKey);
    if (!obj || obj.withdrawn) return null;
    return obj.url;
  }

  async withdraw(key: string, internalReason: string, now: Date = new Date(), domainId = "public"): Promise<WithdrawResult> {
    const partitionedKey = `${domainId}:${key}`;
    const nowIso = now.toISOString();
    this.withdrawnKeys.add(partitionedKey);
    this.cdnPurgeLog.push({ key: partitionedKey, purged_at: nowIso });

    const obj = this.objects.get(partitionedKey);
    if (!obj) {
      return {
        ok: true,
        state: "withdrawn",
        playback_blocked: true,
        cdn_purged: true,
        reason: internalReason,
        recorded_at: nowIso
      };
    }

    obj.withdrawn = true;
    obj.withdrawn_reason = internalReason;

    if (obj.immutable) {
      return {
        ok: true,
        state: "escalated_immutable",
        playback_blocked: true,
        cdn_purged: true,
        reason: `IMMUTABLE_ASSET_MAINTAINER_ESCALATION_REQUIRED:${internalReason}`,
        recorded_at: nowIso
      };
    }

    // Delete mutable object bytes immediately
    this.objects.delete(partitionedKey);
    return {
      ok: true,
      state: "withdrawn",
      playback_blocked: true,
      cdn_purged: true,
      reason: internalReason,
      recorded_at: nowIso
    };
  }
}
