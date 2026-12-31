//! Portable `SKILL.md` discovery across worktree, project root, and user directories.
//!
//! Mirrors `src/core/skills.ts`.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use mgs_git::util::{canonical_root, is_general_workspace, js_locale_cmp};
use mgs_protocol::{DiscoveredSkill, MangosteenResult, SkillSource};
use regex::Regex;

pub const MAX_SKILL_MD_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSkillFrontmatter {
    pub name: Option<String>,
    pub description: Option<String>,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedSkillContent {
    pub skill: DiscoveredSkill,
    pub content: String,
}

fn read_skill_file_bounded(file_path: &Path, max_bytes: usize) -> io::Result<String> {
    // Follow symlinks (e.g. `npx skills` installs symlinked SKILL.md entries) while ensuring regular file & size cap.
    let real_path = fs::canonicalize(file_path)?;
    let meta = fs::metadata(&real_path)?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Not a regular file: {}", file_path.display()),
        ));
    }
    let file = File::open(&real_path)?;
    let to_read = (meta.len() as usize).min(max_bytes);
    let mut buf = Vec::with_capacity(to_read);
    file.take(to_read as u64).read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Parses optional YAML frontmatter (`--- ... ---`) from a `SKILL.md` file.
pub fn parse_skill_markdown(raw: &str) -> ParsedSkillFrontmatter {
    static KV_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = raw.trim_start();
    if !trimmed.starts_with("---") {
        return ParsedSkillFrontmatter {
            name: None,
            description: None,
            body: raw.trim().to_string(),
        };
    }
    let Some(rel_end) = trimmed[3..].find("\n---") else {
        return ParsedSkillFrontmatter {
            name: None,
            description: None,
            body: raw.trim().to_string(),
        };
    };
    let end_idx = 3 + rel_end;
    let fm = &trimmed[3..end_idx];
    let body = trimmed[end_idx + 4..].trim().to_string();

    let kv_re = KV_RE.get_or_init(|| Regex::new(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$").unwrap());
    let block_re = BLOCK_RE.get_or_init(|| Regex::new(r"^[|>][-+]?$").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());

    let mut name: Option<String> = None;
    let mut description: Option<String> = None;

    let lines: Vec<&str> = fm.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let raw_line = lines[i];
        if raw_line.starts_with(char::is_whitespace) {
            i += 1;
            continue;
        }
        let Some(caps) = kv_re.captures(raw_line.trim()) else {
            i += 1;
            continue;
        };
        let key = caps[1].to_ascii_lowercase();
        let raw_val = caps[2].trim();

        if key == "description" && block_re.is_match(raw_val) {
            let folded = raw_val.starts_with('>');
            let mut block_lines: Vec<&str> = Vec::new();
            while i + 1 < lines.len() {
                let next_line = lines[i + 1];
                if next_line.trim().is_empty() {
                    block_lines.push("");
                    i += 1;
                    continue;
                }
                if next_line.starts_with(char::is_whitespace) {
                    block_lines.push(next_line.trim());
                    i += 1;
                    continue;
                }
                break;
            }
            let joined_raw = if folded {
                block_lines.join(" ")
            } else {
                block_lines.join("\n")
            };
            let joined = ws_re.replace_all(&joined_raw, " ").trim().to_string();
            if !joined.is_empty() {
                description = Some(joined);
            }
            i += 1;
            continue;
        }

        let val = strip_single_outer_quotes(raw_val);
        if key == "name" && !val.is_empty() {
            name = Some(val.to_string());
        }
        if key == "description" && !val.is_empty() {
            description = Some(val.to_string());
        }
        i += 1;
    }

    ParsedSkillFrontmatter {
        name,
        description,
        body,
    }
}

fn strip_single_outer_quotes(s: &str) -> &str {
    let s = s
        .strip_prefix('"')
        .or_else(|| s.strip_prefix('\''))
        .unwrap_or(s);
    s.strip_suffix('"')
        .or_else(|| s.strip_suffix('\''))
        .unwrap_or(s)
}

fn scan_skills_directory(
    dir_path: &Path,
    source: SkillSource,
    seen: &mut HashMap<String, DiscoveredSkill>,
) {
    if !dir_path.exists() {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir_path) else {
        return;
    };
    let mut entries: Vec<_> = read_dir.flatten().collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() && !file_type.is_symlink() {
            continue;
        }
        let skill_md_path = dir_path.join(entry.file_name()).join("SKILL.md");
        if !skill_md_path.exists() {
            continue;
        }
        let Ok(raw) = read_skill_file_bounded(&skill_md_path, MAX_SKILL_MD_BYTES) else {
            continue;
        };
        let parsed = parse_skill_markdown(&raw);
        let fallback_name = entry.file_name().to_string_lossy().into_owned();
        let name = parsed.name.unwrap_or(fallback_name).trim().to_string();
        if name.is_empty() || seen.contains_key(&name) {
            continue;
        }
        let fallback_desc = parsed
            .body
            .lines()
            .map(|line| line.trim_start_matches('#').trim())
            .find(|line| !line.is_empty())
            .unwrap_or("")
            .to_string();
        let desc_full = parsed.description.unwrap_or(fallback_desc);
        let description: String = desc_full.chars().take(200).collect();

        seen.insert(
            name.clone(),
            DiscoveredSkill {
                name,
                description,
                path: skill_md_path.to_string_lossy().into_owned(),
                source,
            },
        );
    }
}

fn project_skill_subdirs(root_dir: &Path) -> [PathBuf; 5] {
    [
        root_dir.join(".agents").join("skills"),
        root_dir.join(".mangosteen").join("skills"),
        root_dir.join(".claude").join("skills"),
        root_dir.join(".codex").join("skills"),
        root_dir.join(".gemini").join("skills"),
    ]
}

fn user_skill_subdirs(home: &Path) -> [PathBuf; 4] {
    [
        home.join(".agents").join("skills"),
        home.join(".claude").join("skills"),
        home.join(".codex").join("skills"),
        home.join(".gemini").join("skills"),
    ]
}

/// Discovers user-global `SKILL.md` definitions under an explicit `home` directory.
pub fn discover_user_skills_in(home: &Path) -> Vec<DiscoveredSkill> {
    let mut seen = HashMap::new();
    for dir in user_skill_subdirs(home) {
        scan_skills_directory(&dir, SkillSource::User, &mut seen);
    }
    let mut list: Vec<DiscoveredSkill> = seen.into_values().collect();
    list.sort_by(|a, b| js_locale_cmp(&a.name, &b.name));
    list
}

/// Discovers user-global `SKILL.md` definitions (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/skills`).
pub fn discover_user_skills() -> Vec<DiscoveredSkill> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    discover_user_skills_in(&home)
}

/// Discovers portable `SKILL.md` definitions across task worktree (`code_root`), project root,
/// and an explicit `home` directory.
pub fn discover_project_skills_with_home(
    project_root: impl AsRef<Path>,
    code_root: Option<&Path>,
    home: Option<&Path>,
) -> MangosteenResult<Vec<DiscoveredSkill>> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Ok(home.map(discover_user_skills_in).unwrap_or_default());
    }

    let mut seen = HashMap::new();

    if let Some(cr) = code_root
        && let Ok(worktree_base) = canonical_root(cr)
        && worktree_base != base
    {
        for dir in project_skill_subdirs(&worktree_base) {
            scan_skills_directory(&dir, SkillSource::Project, &mut seen);
        }
    }

    for dir in project_skill_subdirs(&base) {
        scan_skills_directory(&dir, SkillSource::Project, &mut seen);
    }

    if let Some(home_dir) = home {
        for dir in user_skill_subdirs(home_dir) {
            scan_skills_directory(&dir, SkillSource::User, &mut seen);
        }
    }

    let mut list: Vec<DiscoveredSkill> = seen.into_values().collect();
    list.sort_by(|a, b| {
        if a.source != b.source {
            return if a.source == SkillSource::Project {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        js_locale_cmp(&a.name, &b.name)
    });
    Ok(list)
}

/// Discovers portable `SKILL.md` definitions across task worktree (`code_root`), project root, and user directories.
/// Worktree skills take precedence over project-root skills, which take precedence over user-global skills.
/// For the built-in general workspace, only user-global skills are returned.
pub fn discover_project_skills(
    project_root: impl AsRef<Path>,
    code_root: Option<&Path>,
) -> MangosteenResult<Vec<DiscoveredSkill>> {
    let home = dirs::home_dir();
    discover_project_skills_with_home(project_root, code_root, home.as_deref())
}

/// Loads the prompt body of a named skill using an explicit `home` directory.
pub fn load_skill_prompt_content_with_home(
    project_root: impl AsRef<Path>,
    skill_name: &str,
    code_root: Option<&Path>,
    home: Option<&Path>,
) -> MangosteenResult<Option<LoadedSkillContent>> {
    let skills = discover_project_skills_with_home(project_root, code_root, home)?;
    let Some(found) = skills.into_iter().find(|s| s.name == skill_name) else {
        return Ok(None);
    };
    let Ok(raw) = read_skill_file_bounded(Path::new(&found.path), MAX_SKILL_MD_BYTES) else {
        return Ok(None);
    };
    let parsed = parse_skill_markdown(&raw);
    let content = if parsed.body.is_empty() {
        raw
    } else {
        parsed.body
    };
    Ok(Some(LoadedSkillContent {
        skill: found,
        content,
    }))
}

/// Loads the prompt body of a named skill discovered across worktree, project root, and user directories.
pub fn load_skill_prompt_content(
    project_root: impl AsRef<Path>,
    skill_name: &str,
    code_root: Option<&Path>,
) -> MangosteenResult<Option<LoadedSkillContent>> {
    let home = dirs::home_dir();
    load_skill_prompt_content_with_home(project_root, skill_name, code_root, home.as_deref())
}
