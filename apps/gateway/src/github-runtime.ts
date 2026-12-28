import { GitHubSourceClient, parseGitHubSkillInput, SkillChoiceRequired } from "@soirepo/source";
export interface RuntimeGitHubTarget {
  repository_id: string; repository: string; commit_sha: string; scope_path: string; license_spdx: string; scope_id: string; target_key: string; snapshot_hash: string; file_count: number; total_bytes: number; target_kind?: "skill" | "repository"; choices?: string[];
}
export async function resolveGitHubSkillTarget(rawUrl: string, options: { token?: string; fetchImpl?: typeof fetch; allowMultiSkillRoot?: boolean } = {}): Promise<RuntimeGitHubTarget> {
  const parsed = parseGitHubSkillInput(rawUrl);
  if ((parsed.inputKind === "raw" || parsed.inputKind === "blob") && !new URL(rawUrl).pathname.endsWith("/SKILL.md")) throw new Error("INVALID_SKILL_FILE");
  const allowRepositoryFallback = parsed.inputKind !== "blob" && parsed.inputKind !== "raw";
  try {
    const { snapshot, target } = await new GitHubSourceClient(options).fetchSkillSnapshot(parsed, {
      contentMode: "metadata",
      ...(options.allowMultiSkillRoot ? { allowMultiSkillRoot: true } : {}),
      ...(allowRepositoryFallback ? { allowRepositoryFallback: true } : {})
    });
    return { ...target, target_kind: target.kind ?? "skill", scope_id: snapshot.scope_id, target_key: snapshot.target_key, file_count: snapshot.files.length, total_bytes: snapshot.total_bytes };
  } catch (error) {
    if (error instanceof SkillChoiceRequired) {
      return {
        repository_id: "",
        license_spdx: "NOASSERTION",
        scope_id: "",
        target_key: "",
        snapshot_hash: "",
        file_count: 0,
        total_bytes: 0,
        target_kind: "skill",
        repository: error.repository,
        commit_sha: error.commit,
        scope_path: ".",
        choices: error.choices
      };
    }
    throw error;
  }
}
