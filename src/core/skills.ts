import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalRoot } from "./fs.ts";
import { isGeneralWorkspace } from "./general_workspace.ts";
import type { DiscoveredSkill } from "./types.ts";

const MAX_SKILL_MD_BYTES = 64 * 1024;

interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  body: string;
}

function readSkillFileBounded(filePath: string, maxBytes: number): string {
  // Follow symlinks (e.g. `npx skills` installs symlinked SKILL.md entries) while ensuring regular file & size cap.
  const realPath = fs.realpathSync(filePath);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }
  const fd = fs.openSync(realPath, "r");
  try {
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, 0) : 0;
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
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
  const fm = trimmed.slice(3, endIdx);
  const body = trimmed.slice(endIdx + 4).trim();
  let name: string | undefined;
  let description: string | undefined;

  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
    if (!m || /^\s+/.test(rawLine)) continue;
    const key = m[1]!.toLowerCase();
    const rawVal = m[2]!.trim();

    if (key === "description" && /^[|>][-+]?$/.test(rawVal)) {
      const folded = rawVal.startsWith(">");
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]!;
        if (nextLine.trim() === "") {
          blockLines.push("");
          i += 1;
          continue;
        }
        if (/^\s+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i += 1;
          continue;
        }
        break;
      }
      const joined = (folded ? blockLines.join(" ") : blockLines.join("\n")).replace(/\s+/g, " ").trim();
      if (joined) description = joined;
      continue;
    }

    const val = rawVal.replace(/^["']|["']$/g, "");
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
      const raw = readSkillFileBounded(skillMdPath, MAX_SKILL_MD_BYTES);
      const parsed = parseSkillMarkdown(raw);
      const name = (parsed.name || entry.name).trim();
      if (!name || seen.has(name)) continue;
      const fallbackDesc =
        parsed.body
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

function projectSkillSubdirs(rootDir: string): string[] {
  return [
    path.join(rootDir, ".agents", "skills"),
    path.join(rootDir, ".mangosteen", "skills"),
    path.join(rootDir, ".claude", "skills"),
    path.join(rootDir, ".codex", "skills"),
    path.join(rootDir, ".gemini", "skills"),
  ];
}

function userSkillSubdirs(home: string): string[] {
  return [
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".gemini", "skills"),
  ];
}

/**
 * Discovers user-global SKILL.md definitions (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/skills`).
 */
export function discoverUserSkills(): DiscoveredSkill[] {
  const home = os.homedir();
  const seen = new Map<string, DiscoveredSkill>();
  for (const dir of userSkillSubdirs(home)) {
    scanSkillsDirectory(dir, "user", seen);
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Discovers portable SKILL.md definitions across task worktree (`codeRoot`), project root, and user directories.
 * Worktree skills take precedence over project-root skills, which take precedence over user-global skills.
 * For the built-in general workspace, only user-global skills are returned.
 */
export function discoverProjectSkills(projectRoot: string, codeRoot?: string): DiscoveredSkill[] {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    return discoverUserSkills();
  }
  const home = os.homedir();
  const seen = new Map<string, DiscoveredSkill>();

  if (codeRoot) {
    try {
      const worktreeBase = canonicalRoot(codeRoot);
      if (worktreeBase !== base) {
        for (const dir of projectSkillSubdirs(worktreeBase)) {
          scanSkillsDirectory(dir, "project", seen);
        }
      }
    } catch {
      // Ignore unavailable worktree path and fall back to projectRoot.
    }
  }

  for (const dir of projectSkillSubdirs(base)) {
    scanSkillsDirectory(dir, "project", seen);
  }

  for (const dir of userSkillSubdirs(home)) {
    scanSkillsDirectory(dir, "user", seen);
  }

  return Array.from(seen.values()).sort((a, b) => {
    if (a.source !== b.source) return a.source === "project" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function loadSkillPromptContent(
  projectRoot: string,
  skillName: string,
  codeRoot?: string,
): { skill: DiscoveredSkill; content: string } | null {
  const skills = discoverProjectSkills(projectRoot, codeRoot);
  const found = skills.find((s) => s.name === skillName);
  if (!found) return null;
  try {
    const raw = readSkillFileBounded(found.path, MAX_SKILL_MD_BYTES);
    const parsed = parseSkillMarkdown(raw);
    return { skill: found, content: parsed.body || raw };
  } catch {
    return null;
  }
}
