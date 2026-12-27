import { execFileSync } from "node:child_process";

function checkBinary(cmd: string, args: string[]): { installed: boolean; version?: string; error?: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 5000 }).trim();
    return { installed: true, version: out.split("\n")[0] };
  } catch (err) {
    return {
      installed: false,
      error: err instanceof Error ? err.message.split("\n")[0] : "not installed"
    };
  }
}

const report = {
  checked_at: new Date().toISOString(),
  mode: "smoke_probe",
  engines: {
    clawscan: checkBinary("clawscan", ["--version"]),
    skillspector: checkBinary("skillspector", ["--version"]),
    cisco_skill_scanner: checkBinary("skill-scanner", ["--version"])
  },
  note: "Live binary smoke check requires pinned OCI scan container or local SkillSpector + Cisco Skill Scanner binaries."
};

process.stdout.write(JSON.stringify(report, null, 2) + "\n");
