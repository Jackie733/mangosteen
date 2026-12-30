//! Automation input validation and DST-safe next-run schedule computation.
//!
//! Mirrors `src/hub/automation_schedule.ts` with 100% parity including:
//! - Strict validation of manual, interval (`1..=168` hours), daily, and weekdays schedules
//! - Strict validation of `ask` and Gitee (`digest` / `changes`) actions and printable-ASCII tokens
//! - Full RFC 8536 TZif v1/v2/v3 + POSIX TZ footer timezone resolution (skipping DST spring-forward
//!   gaps and running fall-back repeated hours exactly once)

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{Datelike, NaiveDate, TimeZone, Utc};
use mgs_core::validate::{TASK_ID_RE, as_safe_int};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Map, Value};

use super::gitee::is_gitee_repo;
use super::types::{AutomationAction, AutomationInput, AutomationSchedule};

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;

static TIME_HH_MM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[01]\d|2[0-3]):[0-5]\d$").expect("valid regex"));

static TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[!-~]{1,1024}$").expect("valid regex"));

fn invalid<T>(message: impl Into<String>) -> MangosteenResult<T> {
    Err(MangosteenError::new(
        MangosteenErrorCode::InvalidInput,
        message,
    ))
}

fn require_object(value: &Value) -> MangosteenResult<&Map<String, Value>> {
    match value.as_object() {
        Some(obj) => Ok(obj),
        None => invalid("自动化配置格式不正确"),
    }
}

fn parse_schedule(raw: &Value) -> MangosteenResult<AutomationSchedule> {
    let obj = require_object(raw)?;
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "manual" {
        return Ok(AutomationSchedule::Manual);
    }
    if kind == "interval" {
        let Some(hours_val) = obj.get("hours") else {
            return invalid("间隔应为 1 至 168 整小时");
        };
        let Some(hours) = as_safe_int(hours_val) else {
            return invalid("间隔应为 1 至 168 整小时");
        };
        if !(1..=168).contains(&hours) {
            return invalid("间隔应为 1 至 168 整小时");
        }
        return Ok(AutomationSchedule::Interval {
            hours: hours as u32,
        });
    }
    if kind != "weekdays" && kind != "daily" {
        return invalid("不支持的自动化周期");
    }
    let Some(time) = obj.get("time").and_then(Value::as_str) else {
        return invalid("时间格式应为 HH:mm");
    };
    if !TIME_HH_MM_RE.is_match(time) {
        return invalid("时间格式应为 HH:mm");
    }
    let Some(tz_raw) = obj.get("timeZone").and_then(Value::as_str) else {
        return invalid("请选择时区");
    };
    if tz_raw.trim().is_empty() {
        return invalid("请选择时区");
    }
    let tz = IanaTimeZone::load(tz_raw.trim())?;
    if kind == "weekdays" {
        Ok(AutomationSchedule::Weekdays {
            time: time.to_string(),
            time_zone: tz.canonical_name,
        })
    } else {
        Ok(AutomationSchedule::Daily {
            time: time.to_string(),
            time_zone: tz.canonical_name,
        })
    }
}

fn parse_action(raw: &Value) -> MangosteenResult<AutomationAction> {
    let obj = require_object(raw)?;
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "ask" {
        let project_id = obj.get("projectId").and_then(Value::as_str).unwrap_or("");
        let task_id = obj.get("taskId").and_then(Value::as_str).unwrap_or("");
        if project_id.is_empty() || !TASK_ID_RE.is_match(task_id) {
            return invalid("请选择已有的项目和任务");
        }
        let Some(question) = obj.get("question").and_then(Value::as_str) else {
            return invalid("问题不能为空且不能超过 32KB");
        };
        if question.trim().is_empty() || question.len() > 32 * 1024 {
            return invalid("问题不能为空且不能超过 32KB");
        }
        return Ok(AutomationAction::Ask {
            project_id: project_id.to_string(),
            task_id: task_id.to_string(),
            question: question.trim().to_string(),
        });
    }
    if kind != "digest" && kind != "changes" {
        return invalid("未知的自动化操作");
    }
    let Some(repos_arr) = obj.get("repos").and_then(Value::as_array) else {
        return invalid("请指定 1 至 20 个 Gitee 仓库");
    };
    if repos_arr.is_empty() || repos_arr.len() > 20 {
        return invalid("请指定 1 至 20 个 Gitee 仓库");
    }
    let mut unique = BTreeSet::new();
    for item in repos_arr {
        let Some(s) = item.as_str() else {
            return invalid("仓库请填写 owner/repo");
        };
        let trimmed = s.trim();
        if !is_gitee_repo(trimmed) {
            return invalid("仓库请填写 owner/repo");
        }
        unique.insert(trimmed.to_string());
    }
    let repos: Vec<String> = unique.into_iter().collect();
    if kind == "digest" {
        Ok(AutomationAction::Digest { repos })
    } else {
        Ok(AutomationAction::Changes { repos })
    }
}

pub fn parse_automation(
    raw: &Value,
    saved_token: Option<&str>,
) -> MangosteenResult<AutomationInput> {
    let obj = require_object(raw)?;
    let Some(name_raw) = obj.get("name").and_then(Value::as_str) else {
        return invalid("请填写 100 字以内的名称");
    };
    let trimmed_name = name_raw.trim();
    if trimmed_name.is_empty() || trimmed_name.encode_utf16().count() > 100 {
        return invalid("请填写 100 字以内的名称");
    }
    let Some(enabled) = obj.get("enabled").and_then(Value::as_bool) else {
        return invalid("请指定启用和通知设置");
    };
    let Some(notify) = obj.get("notify").and_then(Value::as_bool) else {
        return invalid("请指定启用和通知设置");
    };
    let action_val = obj.get("action").unwrap_or(&Value::Null);
    let schedule_val = obj.get("schedule").unwrap_or(&Value::Null);
    let action = parse_action(action_val)?;
    let schedule = parse_schedule(schedule_val)?;

    let token = if matches!(action, AutomationAction::Ask { .. }) {
        None
    } else {
        let token_raw = match obj.get("token") {
            Some(v) => v.as_str(),
            None => saved_token,
        };
        let Some(t) = token_raw else {
            return invalid("请填写 Gitee 私人令牌");
        };
        let trimmed = t.trim();
        if !TOKEN_RE.is_match(trimmed) {
            return invalid("请填写 Gitee 私人令牌");
        }
        Some(trimmed.to_string())
    };

    Ok(AutomationInput {
        name: trimmed_name.to_string(),
        schedule,
        action,
        enabled,
        notify,
        token,
    })
}

/// The next strictly future occurrence (in Unix epoch milliseconds).
/// Intervals stay anchored even after a suspended clock.
pub fn next_automation_at(
    schedule: &AutomationSchedule,
    now: i64,
    anchor: Option<i64>,
) -> MangosteenResult<Option<i64>> {
    let anchor = anchor.unwrap_or(now);
    match schedule {
        AutomationSchedule::Manual => Ok(None),
        AutomationSchedule::Interval { hours } => {
            let period = i64::from(*hours) * HOUR_MS;
            let step = (now - anchor).div_euclid(period) + 1;
            Ok(Some(anchor + step * period))
        }
        AutomationSchedule::Weekdays { time, time_zone }
        | AutomationSchedule::Daily { time, time_zone } => {
            let is_weekdays = matches!(schedule, AutomationSchedule::Weekdays { .. });
            let tz = IanaTimeZone::load(time_zone)?;
            let local_minute_ms = |at_ms: i64| -> i64 {
                let secs = at_ms.div_euclid(1000);
                let offset_ms = i64::from(tz.offset_seconds_at(secs)) * 1000;
                (at_ms + offset_ms).div_euclid(60_000) * 60_000
            };

            let (hour_str, minute_str) = time.split_once(':').ok_or_else(|| {
                MangosteenError::new(MangosteenErrorCode::InvalidInput, "时间格式应为 HH:mm")
            })?;
            let hour: i64 = hour_str.parse().map_err(|_| {
                MangosteenError::new(MangosteenErrorCode::InvalidInput, "时间格式应为 HH:mm")
            })?;
            let minute: i64 = minute_str.parse().map_err(|_| {
                MangosteenError::new(MangosteenErrorCode::InvalidInput, "时间格式应为 HH:mm")
            })?;

            let today = local_minute_ms(now).div_euclid(DAY_MS) * DAY_MS;
            for i in 0..8_i64 {
                let date = today + i * DAY_MS;
                let dt = Utc.timestamp_millis_opt(date).single().ok_or_else(|| {
                    MangosteenError::new(MangosteenErrorCode::InvalidInput, "无法计算下次运行时间")
                })?;
                let weekday = dt.weekday().num_days_from_sunday(); // 0 = Sun, 6 = Sat
                if is_weekdays && (weekday == 0 || weekday == 6) {
                    continue;
                }
                let wall = date + hour * HOUR_MS + minute * 60_000;
                // Start with yesterday's offset for the first instance of a repeated hour. Skip DST gaps.
                let mut at = wall - DAY_MS;
                for _ in 0..3 {
                    let delta = wall - local_minute_ms(at);
                    if delta == 0 {
                        if at > now {
                            return Ok(Some(at));
                        }
                        break;
                    }
                    at += delta;
                }
            }
            invalid("无法计算下次运行时间")
        }
    }
}

// ---------------------------------------------------------------------------
// RFC 8536 TZif v1/v2/v3 + POSIX TZ string timezone engine (zero extra deps)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct IanaTimeZone {
    canonical_name: String,
    kind: TzKind,
}

#[derive(Debug, Clone)]
enum TzKind {
    Fixed(i32),
    Tzif {
        transitions: Vec<i64>,
        transition_offsets: Vec<i32>,
        default_offset: i32,
        posix_footer: Option<PosixTzRule>,
    },
}

impl IanaTimeZone {
    fn load(name: &str) -> MangosteenResult<Self> {
        let trimmed = name.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('/')
            || trimmed.contains('\\')
            || trimmed.contains("..")
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+'))
        {
            return invalid("请选择有效的时区");
        }

        // Canonical UTC / GMT fast paths (also works on minimal containers / Windows without zoneinfo).
        let lower = trimmed.to_ascii_lowercase();
        if matches!(lower.as_str(), "utc" | "etc/utc" | "gmt" | "etc/gmt" | "z") {
            return Ok(Self {
                canonical_name: "UTC".to_string(),
                kind: TzKind::Fixed(0),
            });
        }
        if let Some(rest) = trimmed.strip_prefix("Etc/GMT")
            && let Some(offset_hours) = parse_etc_gmt_offset(rest)
        {
            return Ok(Self {
                canonical_name: trimmed.to_string(),
                kind: TzKind::Fixed(offset_hours * 3600),
            });
        }

        // Try system TZif database.
        if let Some(bytes) = read_tzif_bytes(trimmed)
            && let Some(kind) = parse_tzif(&bytes)
        {
            return Ok(Self {
                canonical_name: trimmed.to_string(),
                kind,
            });
        }

        // Fallback built-in fixed-offset table for common IANA zones when running on hosts without
        // `/usr/share/zoneinfo` (e.g. stripped Windows environments).
        if let Some(fixed_offset) = fallback_common_fixed_zone(trimmed) {
            return Ok(Self {
                canonical_name: trimmed.to_string(),
                kind: TzKind::Fixed(fixed_offset),
            });
        }

        invalid("请选择有效的时区")
    }

    fn offset_seconds_at(&self, unix_secs: i64) -> i32 {
        match &self.kind {
            TzKind::Fixed(off) => *off,
            TzKind::Tzif {
                transitions,
                transition_offsets,
                default_offset,
                posix_footer,
            } => {
                if transitions.is_empty() {
                    return posix_footer
                        .as_ref()
                        .map(|r| r.offset_seconds_at(unix_secs))
                        .unwrap_or(*default_offset);
                }
                if let Some(&last_t) = transitions.last()
                    && unix_secs >= last_t
                    && let Some(rule) = posix_footer.as_ref()
                {
                    return rule.offset_seconds_at(unix_secs);
                }
                let idx = transitions.partition_point(|&t| t <= unix_secs);
                if idx == 0 {
                    *default_offset
                } else {
                    transition_offsets[idx - 1]
                }
            }
        }
    }
}

fn parse_etc_gmt_offset(suffix: &str) -> Option<i32> {
    if suffix.is_empty() || suffix == "+0" || suffix == "-0" || suffix == "0" {
        return Some(0);
    }
    let sign = suffix.as_bytes().first().copied()?;
    let mag: i32 = suffix[1..].parse().ok()?;
    // POSIX Etc/GMT sign convention: Etc/GMT-8 is UTC+8, Etc/GMT+5 is UTC-5.
    match sign {
        b'-' if (1..=14).contains(&mag) => Some(mag),
        b'+' if (1..=12).contains(&mag) => Some(-mag),
        _ => None,
    }
}

fn fallback_common_fixed_zone(name: &str) -> Option<i32> {
    match name {
        "Asia/Shanghai" | "Asia/Chongqing" | "Asia/Hong_Kong" | "Asia/Taipei"
        | "Asia/Singapore" => Some(8 * 3600),
        "Asia/Tokyo" | "Asia/Seoul" => Some(9 * 3600),
        "Asia/Kolkata" => Some(5 * 3600 + 1800),
        _ => None,
    }
}

fn read_tzif_bytes(zone: &str) -> Option<Vec<u8>> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(tzdir) = std::env::var("TZDIR")
        && !tzdir.trim().is_empty()
    {
        dirs.push(PathBuf::from(tzdir));
    }
    dirs.push(PathBuf::from("/usr/share/zoneinfo"));
    dirs.push(PathBuf::from("/var/db/timezone/zoneinfo"));
    dirs.push(PathBuf::from("/usr/lib/zoneinfo"));
    dirs.push(PathBuf::from("/etc/zoneinfo"));

    for dir in dirs {
        let candidate = dir.join(zone);
        if is_regular_tzif_file(&candidate)
            && let Ok(bytes) = std::fs::read(&candidate)
            && bytes.starts_with(b"TZif")
        {
            return Some(bytes);
        }
    }
    None
}

fn is_regular_tzif_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|m| m.is_file())
        .unwrap_or(false)
}

fn read_be_u32(data: &[u8], pos: &mut usize) -> Option<u32> {
    let slice = data.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_be_i32(data: &[u8], pos: &mut usize) -> Option<i32> {
    let slice = data.get(*pos..*pos + 4)?;
    *pos += 4;
    Some(i32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_be_i64(data: &[u8], pos: &mut usize) -> Option<i64> {
    let slice = data.get(*pos..*pos + 8)?;
    *pos += 8;
    Some(i64::from_be_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn parse_tzif(data: &[u8]) -> Option<TzKind> {
    if data.len() < 44 || &data[0..4] != b"TZif" {
        return None;
    }
    let version = data[4];
    let mut pos = 20usize;
    let isutcnt = read_be_u32(data, &mut pos)? as usize;
    let isstdcnt = read_be_u32(data, &mut pos)? as usize;
    let leapcnt = read_be_u32(data, &mut pos)? as usize;
    let timecnt = read_be_u32(data, &mut pos)? as usize;
    let typecnt = read_be_u32(data, &mut pos)? as usize;
    let charcnt = read_be_u32(data, &mut pos)? as usize;

    let v1_body_len = timecnt
        .checked_mul(5)?
        .checked_add(typecnt.checked_mul(6)?)?
        .checked_add(charcnt)?
        .checked_add(leapcnt.checked_mul(8)?)?
        .checked_add(isstdcnt)?
        .checked_add(isutcnt)?;

    if matches!(version, b'2' | b'3') {
        pos = pos.checked_add(v1_body_len)?;
        if data.get(pos..pos + 4) != Some(b"TZif") {
            return None;
        }
        pos += 20;
        let isutcnt2 = read_be_u32(data, &mut pos)? as usize;
        let isstdcnt2 = read_be_u32(data, &mut pos)? as usize;
        let leapcnt2 = read_be_u32(data, &mut pos)? as usize;
        let timecnt2 = read_be_u32(data, &mut pos)? as usize;
        let typecnt2 = read_be_u32(data, &mut pos)? as usize;
        let charcnt2 = read_be_u32(data, &mut pos)? as usize;

        let mut transitions = Vec::with_capacity(timecnt2);
        for _ in 0..timecnt2 {
            transitions.push(read_be_i64(data, &mut pos)?);
        }
        let type_indices = data.get(pos..pos + timecnt2)?.to_vec();
        pos += timecnt2;

        let mut tt_offsets = Vec::with_capacity(typecnt2);
        for _ in 0..typecnt2 {
            let utoff = read_be_i32(data, &mut pos)?;
            pos += 2; // isdst + desigidx
            tt_offsets.push(utoff);
        }
        if tt_offsets.is_empty() {
            return None;
        }

        let skip_tail = charcnt2
            .checked_add(leapcnt2.checked_mul(12)?)?
            .checked_add(isstdcnt2)?
            .checked_add(isutcnt2)?;
        pos = pos.checked_add(skip_tail)?;

        let posix_footer = data
            .get(pos..)
            .and_then(|rest| std::str::from_utf8(rest).ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(PosixTzRule::parse);

        let mut transition_offsets = Vec::with_capacity(timecnt2);
        for idx in type_indices {
            transition_offsets.push(*tt_offsets.get(idx as usize)?);
        }
        let default_offset = tt_offsets[0];
        Some(TzKind::Tzif {
            transitions,
            transition_offsets,
            default_offset,
            posix_footer,
        })
    } else {
        let mut transitions = Vec::with_capacity(timecnt);
        for _ in 0..timecnt {
            transitions.push(i64::from(read_be_i32(data, &mut pos)?));
        }
        let type_indices = data.get(pos..pos + timecnt)?.to_vec();
        pos += timecnt;
        let mut tt_offsets = Vec::with_capacity(typecnt);
        for _ in 0..typecnt {
            let utoff = read_be_i32(data, &mut pos)?;
            pos += 2;
            tt_offsets.push(utoff);
        }
        if tt_offsets.is_empty() {
            return None;
        }
        let mut transition_offsets = Vec::with_capacity(timecnt);
        for idx in type_indices {
            transition_offsets.push(*tt_offsets.get(idx as usize)?);
        }
        Some(TzKind::Tzif {
            transitions,
            transition_offsets,
            default_offset: tt_offsets[0],
            posix_footer: None,
        })
    }
}

#[derive(Debug, Clone)]
struct PosixTzRule {
    std_offset_secs: i32,
    dst: Option<PosixDstRule>,
}

#[derive(Debug, Clone)]
struct PosixDstRule {
    dst_offset_secs: i32,
    start: PosixTransitionRule,
    end: PosixTransitionRule,
}

#[derive(Debug, Clone)]
struct PosixTransitionRule {
    kind: PosixDateKind,
    time_secs: i32,
}

#[derive(Debug, Clone)]
enum PosixDateKind {
    MonthWeekDay { month: u32, week: u32, weekday: u32 },
    JulianZeroBased(u32),
    JulianOneBased(u32),
}

impl PosixTzRule {
    fn parse(raw: &str) -> Option<Self> {
        let mut rest = raw.trim();
        rest = skip_tz_name(rest)?;
        let (std_posix_offset, r) = parse_posix_offset(rest)?;
        // POSIX offsets are West-positive (e.g. EST5 = UTC-5, CST-8 = UTC+8).
        let std_offset_secs = -std_posix_offset;
        rest = r;
        if rest.is_empty() {
            return Some(Self {
                std_offset_secs,
                dst: None,
            });
        }

        rest = skip_tz_name(rest)?;
        let (dst_offset_secs, r) = if rest.starts_with(',') {
            (std_offset_secs + 3600, rest)
        } else {
            let (dst_posix, r2) = parse_posix_offset(rest)?;
            (-dst_posix, r2)
        };
        let r = r.strip_prefix(',')?;
        let (start_str, end_str) = r.split_once(',')?;
        let start = PosixTransitionRule::parse(start_str)?;
        let end = PosixTransitionRule::parse(end_str)?;
        Some(Self {
            std_offset_secs,
            dst: Some(PosixDstRule {
                dst_offset_secs,
                start,
                end,
            }),
        })
    }

    fn offset_seconds_at(&self, unix_secs: i64) -> i32 {
        let Some(dst) = self.dst.as_ref() else {
            return self.std_offset_secs;
        };
        let Some(dt) = Utc.timestamp_opt(unix_secs, 0).single() else {
            return self.std_offset_secs;
        };
        let year = dt.year();
        let start_utc = dst.start.utc_timestamp(year, self.std_offset_secs);
        let end_utc = dst.end.utc_timestamp(year, dst.dst_offset_secs);
        let in_dst = if start_utc < end_utc {
            unix_secs >= start_utc && unix_secs < end_utc
        } else {
            unix_secs >= start_utc || unix_secs < end_utc
        };
        if in_dst {
            dst.dst_offset_secs
        } else {
            self.std_offset_secs
        }
    }
}

impl PosixTransitionRule {
    fn parse(raw: &str) -> Option<Self> {
        let (date_part, time_part) = match raw.split_once('/') {
            Some((d, t)) => (d, Some(t)),
            None => (raw, None),
        };
        let kind = if let Some(m_rest) = date_part.strip_prefix('M') {
            let mut parts = m_rest.split('.');
            let month = parts.next()?.parse::<u32>().ok()?;
            let week = parts.next()?.parse::<u32>().ok()?;
            let weekday = parts.next()?.parse::<u32>().ok()?;
            PosixDateKind::MonthWeekDay {
                month,
                week,
                weekday,
            }
        } else if let Some(j_rest) = date_part.strip_prefix('J') {
            PosixDateKind::JulianOneBased(j_rest.parse::<u32>().ok()?)
        } else {
            PosixDateKind::JulianZeroBased(date_part.parse::<u32>().ok()?)
        };
        let time_secs = match time_part {
            Some(tp) => {
                let (secs, rem) = parse_posix_offset(tp)?;
                if !rem.is_empty() {
                    return None;
                }
                secs
            }
            None => 2 * 3600,
        };
        Some(Self { kind, time_secs })
    }

    fn utc_timestamp(&self, year: i32, active_offset_secs: i32) -> i64 {
        let date = match self.kind {
            PosixDateKind::MonthWeekDay {
                month,
                week,
                weekday,
            } => {
                let first = NaiveDate::from_ymd_opt(year, month, 1)
                    .unwrap_or_else(|| NaiveDate::from_ymd_opt(year, 1, 1).expect("valid date"));
                let first_wd = first.weekday().num_days_from_sunday();
                let delta = (weekday + 7 - first_wd) % 7;
                let mut day = 1 + delta + (week.saturating_sub(1)) * 7;
                let max_day = days_in_month(year, month);
                while day > max_day {
                    day -= 7;
                }
                NaiveDate::from_ymd_opt(year, month, day).unwrap_or(first)
            }
            PosixDateKind::JulianZeroBased(n) => NaiveDate::from_yo_opt(year, n + 1)
                .unwrap_or_else(|| NaiveDate::from_ymd_opt(year, 1, 1).expect("valid date")),
            PosixDateKind::JulianOneBased(n) => {
                let is_leap = NaiveDate::from_ymd_opt(year, 2, 29).is_some();
                let ordinal = if is_leap && n >= 60 { n + 1 } else { n };
                NaiveDate::from_yo_opt(year, ordinal)
                    .unwrap_or_else(|| NaiveDate::from_ymd_opt(year, 1, 1).expect("valid date"))
            }
        };
        let midnight = date
            .and_hms_opt(0, 0, 0)
            .expect("valid midnight")
            .and_utc()
            .timestamp();
        midnight + i64::from(self.time_secs) - i64::from(active_offset_secs)
    }
}

fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_y, next_m) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(next_y, next_m, 1)
        .and_then(|d| d.pred_opt())
        .map(|d| d.day())
        .unwrap_or(30)
}

fn skip_tz_name(raw: &str) -> Option<&str> {
    if let Some(after_lt) = raw.strip_prefix('<') {
        let end = after_lt.find('>')?;
        Some(&after_lt[end + 1..])
    } else {
        let len = raw.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
        if len < 3 {
            return None;
        }
        Some(&raw[len..])
    }
}

fn parse_posix_offset(raw: &str) -> Option<(i32, &str)> {
    let mut s = raw;
    let sign = if let Some(r) = s.strip_prefix('-') {
        s = r;
        -1
    } else if let Some(r) = s.strip_prefix('+') {
        s = r;
        1
    } else {
        1
    };
    let (hours, mut s) = take_u32(s)?;
    let (minutes, seconds) = if let Some(r) = s.strip_prefix(':') {
        let (m, r2) = take_u32(r)?;
        s = r2;
        if let Some(r3) = s.strip_prefix(':') {
            let (sec, r4) = take_u32(r3)?;
            s = r4;
            (m, sec)
        } else {
            (m, 0)
        }
    } else {
        (0, 0)
    };
    let total = (hours as i32) * 3600 + (minutes as i32) * 60 + (seconds as i32);
    Some((sign * total, s))
}

fn take_u32(raw: &str) -> Option<(u32, &str)> {
    let len = raw.bytes().take_while(|b| b.is_ascii_digit()).count();
    if len == 0 {
        return None;
    }
    let val = raw[..len].parse::<u32>().ok()?;
    Some((val, &raw[len..]))
}
