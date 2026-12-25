import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalRoot, readBoundedText } from "./fs.ts";
import { isGeneralWorkspace } from "./general_workspace.ts";
import type { DiscoveredSkill } from "./types.ts";

const MAX_SKILL_MD_BYTES = 64 * 1024;

interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  body: string;
}

function parseSkillMarkdown(raw: string): ParsedSkillFrontmatter {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("---")) {
    return { body: raw.trim() };
  }
  const endIdx = trimmed.indexOf("\n---", 3);
  if (endIdx === -1) {
    return { body: raw.trim() };
  }
  const fm = trimmed.slice(3, endIdx).trim();
  const body = trimmed.slice(endIdx + 4).trim();
  let name: string | undefined;
  let description: string | undefined;
  for (const line of fm.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }
  return { name, description, body };
}

function scanSkillsDirectory(
  dirPath: string,
  source: "project" | "user",
  seen: Map<string, DiscoveredSkill>,
): void {
  if (!fs.existsSync(dirPath)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillMdPath = path.join(dirPath, entry.name, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) continue;
    try {
      const raw = readBoundedText(skillMdPath, MAX_SKILL_MD_BYTES);
      const parsed = parseSkillMarkdown(raw);
      const name = (parsed.name || entry.name).trim();
      if (!name || seen.has(name)) continue;
      const fallbackDesc = parsed.body
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, "").trim())
        .find((line) => line.length > 0) ?? "";
      seen.set(name, {
        name,
        description: (parsed.description || fallbackDesc).slice(0, 200),
        path: skillMdPath,
        source,
      });
    } catch {
      // Ignore unreadable SKILL.md entries.
    }
  }
}

/**
 * Discovers user-global SKILL.md definitions (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/skills`).
 */
export function discoverUserSkills(): DiscoveredSkill[] {
  const home = os.homedir();
  const seen = new Map<string, DiscoveredSkill>();
  const userDirs = [
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".gemini", "skills"),
  ];
  for (const dir of userDirs) {
    scanSkillsDirectory(dir, "user", seen);
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Discovers portable SKILL.md definitions across standard project and user directories.
 * Project-local skills take precedence over user-global skills with the same name.
 * For the built-in general workspace, only user-global skills are returned.
 */
export function discoverProjectSkills(projectRoot: string): DiscoveredSkill[] {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return discoverUserSkills();
  }
  const home = os.homedir();
  const seen = new Map<string, DiscoveredSkill>();

  const projectDirs = [
    path.join(base, ".agents", "skills"),
    path.join(base, ".mangosteen", "skills"),
    path.join(base, ".claude", "skills"),
    path.join(base, ".codex", "skills"),
    path.join(base, ".gemini", "skills"),
  ];
  for (const dir of projectDirs) {
    scanSkillsDirectory(dir, "project", seen);
  }

  const userDirs = [
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".gemini", "skills"),
  ];
  for (const dir of userDirs) {
    scanSkillsDirectory(dir, "user", seen);
  }

  return Array.from(seen.values()).sort((a, b) => {
    if (a.source !== b.source) return a.source === "project" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function loadSkillPromptContent(projectRoot: string, skillName: string): { skill: DiscoveredSkill; content: string } | null {
  const skills = discoverProjectSkills(projectRoot);
  const found = skills.find((s) => s.name === skillName);
  if (!found) return null;
  try {
    const raw = readBoundedText(found.path, MAX_SKILL_MD_BYTES);
    const parsed = parseSkillMarkdown(raw);
    return { skill: found, content: parsed.body || raw };
  } catch {
    return null;
  }
}
