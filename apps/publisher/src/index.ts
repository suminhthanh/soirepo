import type { RightsDecisionV1, PublicReportV1, TargetKind } from "@soirepo/contracts";
import {
  RegistryPublisher,
  type ContributionManifestV1,
  type PublishInput,
  type PublishResult,
  reconcilePublishedReport,
  validateContributionManifest
} from "@soirepo/registry";

export interface ContributionGateInput {
  manifest: ContributionManifestV1;
  repositoryVisibility: "public" | "private";
  suppressionActive: boolean;
  rights: RightsDecisionV1;
}

export function admitContribution(input: ContributionGateInput): { accepted: boolean; errors: string[] } {
  const errors = validateContributionManifest(input.manifest).errors;
  if (input.repositoryVisibility !== "public") errors.push("REPOSITORY_NOT_PUBLIC");
  if (input.suppressionActive) errors.push("TARGET_SUPPRESSED");
  if (input.rights.decisions.fetch_process !== "allow") errors.push("FETCH_PROCESS_RIGHTS_NOT_ALLOWED");
  return { accepted: errors.length === 0, errors };
}

export interface PublishJob {
  report: PublicReportV1;
  rights: RightsDecisionV1;
  expectedParentSha?: string;
  currentHeadSha?: string;
  revision?: number;
  suppressed?: boolean;
}

export class PublisherService {
  constructor(private readonly publisher: RegistryPublisher) {}

  publish(job: PublishJob): PublishResult {
    const input: PublishInput = job;
    return this.publisher.publishReport(input);
  }

  reconcile(reportPath: string, expectedDigest: string): ReturnType<typeof reconcilePublishedReport> {
    return reconcilePublishedReport(this.publisherRoot(), reportPath, expectedDigest);
  }

  private publisherRoot(): string {
    return this.publisher.getRootDir();
  }
}

export function supportedContributionKinds(): TargetKind[] {
  return ["skill", "repository", "mcp", "plugin", "pull_request", "package"];
}
