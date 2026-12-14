//! 更新内容：从官方 release notes 抓「这次更新修了什么」，并按需译成中文。
//!
//! 数据源（全部在 projects.blender.org 的文档仓库，纯 markdown，体积小）：
//! - `corrective_releases.md`：按 `## Blender X.Y.Z` 分组的逐条修复清单，最理想。
//!   实测 5.0 / 5.1 / 5.3 有；4.2 / 4.5 / 5.2（LTS）/ 5.4 没有。
//! - `index.md`：系列总览，含 `## Compatibility` 兼容性变更，全系列都有。
//! - `bugfixes.md`：全系列修复按模块计数，全系列都有，约 100 KB。
//!
//! 因此分三级降级：逐条清单 → 系列概览（兼容性 + 模块统计）→ 只给官方链接。
//!
//! 翻译走 MyMemory 公共接口（无需 key，实测约 1.2 秒/条），译文写盘永久缓存。
//! 任何一步失败都只降级、不报错，绝不影响检查更新与安装主流程。

use crate::config;
use crate::scanner::version_key;
use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const DOCS_RAW: &str =
    "https://projects.blender.org/blender/blender-developer-docs/raw/branch/main/docs/release_notes";

/// 官方说明页缓存：6 小时。新 patch 发布后能刷出来，又不会每次都打网络。
const MD_TTL: Duration = Duration::from_secs(6 * 3600);

const TRANSLATE_API: &str = "https://api.mymemory.translated.net/get";

/// 单次翻译最多处理的条数（被前端分片调用）
pub const TRANSLATE_BATCH: usize = 20;

// ───────────────────────── 数据结构 ─────────────────────────

#[derive(Serialize, Clone, Debug, Default)]
pub struct ChangeItem {
    /// 英文原文（已去掉尾部的 commit 链接）
    pub text: String,
    /// 分类标签，中文：修复 / 崩溃 / 资产 / 渲染 …
    pub tag: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct ChangelogGroup {
    pub version: String,
    pub items: Vec<ChangeItem>,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct StatItem {
    pub name: String,
    pub count: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Changelog {
    pub available: bool,
    /// "patch"（逐条修复）| "series"（系列概览）| "none"
    pub mode: String,
    pub version_from: String,
    pub version_to: String,
    pub total: u32,
    pub groups: Vec<ChangelogGroup>,
    /// 兼容性变更（series 模式才有）
    pub highlights: Vec<String>,
    /// 各模块修复数量（series 模式才有）
    pub stats: Vec<StatItem>,
    pub url: String,
    pub message: String,
}

impl Changelog {
    /// 拿不到内容时的统一兜底
    pub fn empty(from: &str, to: &str, url: &str, msg: impl Into<String>) -> Self {
        Self {
            available: false,
            mode: "none".into(),
            version_from: from.into(),
            version_to: to.into(),
            url: url.into(),
            message: msg.into(),
            ..Default::default()
        }
    }
}

// ───────────────────────── 抓取 ─────────────────────────

fn new_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(20))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) BlenderUpdater/0.3")
        .build()
}

fn cache_dir() -> PathBuf {
    config::data_root().join("changelog")
}

fn cache_path(series: &str, file: &str) -> PathBuf {
    cache_dir().join(format!("{}-{}", series, file))
}

/// 抓一个 md 文件：命中 6 小时缓存就直接读盘，否则走网络并写回。
/// 拿到空内容、HTTP 错误、网络错误都返回 None（调用方据此降级）。
fn fetch_md(agent: &ureq::Agent, series: &str, file: &str) -> Option<String> {
    let path = cache_path(series, file);
    if let Ok(meta) = std::fs::metadata(&path) {
        let fresh = meta
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .map(|age| age < MD_TTL)
            .unwrap_or(false);
        if fresh {
            if let Ok(text) = std::fs::read_to_string(&path) {
                if !text.trim().is_empty() {
                    return Some(text);
                }
            }
        }
    }

    let url = format!("{}/{}/{}", DOCS_RAW, series, file);
    let text = agent.get(&url).call().ok()?.into_string().ok()?;
    if text.trim().is_empty() {
        return None;
    }
    let _ = std::fs::create_dir_all(cache_dir());
    let _ = std::fs::write(&path, &text);
    Some(text)
}

// ───────────────────────── 解析 ─────────────────────────

struct RawRelease {
    version: String,
    items: Vec<String>,
}

fn ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s*\((?:blender/blender)[@#][^)]*\)\s*$").unwrap())
}

/// 去掉条目尾部的 `(blender/blender@abc123)` / `(blender/blender#123456)`
fn clean_item(raw: &str) -> Option<String> {
    let s = ref_re().replace(raw.trim(), "").trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 解析 `corrective_releases.md`：按 `## Blender X.Y.Z` 切成若干段，段内 `*` / `-` 是条目
fn parse_corrective(md: &str) -> Vec<RawRelease> {
    let mut out: Vec<RawRelease> = Vec::new();
    for line in md.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("## ") {
            let v = rest.trim();
            if let Some(ver) = v.strip_prefix("Blender ") {
                let ver = ver.trim();
                // 只要形如 5.3.1 的版本号，跳过别的二级标题
                if ver.split('.').count() == 3 && ver.chars().all(|c| c.is_ascii_digit() || c == '.') {
                    out.push(RawRelease {
                        version: ver.to_string(),
                        items: Vec::new(),
                    });
                }
            }
            continue;
        }
        let bullet = t.strip_prefix("* ").or_else(|| t.strip_prefix("- "));
        if let (Some(body), Some(last)) = (bullet, out.last_mut()) {
            if let Some(clean) = clean_item(body) {
                last.items.push(clean);
            }
        }
    }
    out
}

/// 解析 `index.md` 的 `## Compatibility` 小节
fn parse_compatibility(md: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_section = false;
    for line in md.lines() {
        let t = line.trim();
        if let Some(head) = t.strip_prefix("## ") {
            in_section = head.trim().eq_ignore_ascii_case("compatibility");
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some(body) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) {
            if let Some(clean) = clean_item(body) {
                out.push(clean);
            }
        }
    }
    out
}

/// 解析 `bugfixes.md` 的 `## 模块名: 数量`
fn parse_stats(md: &str) -> Vec<StatItem> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?m)^##\s+(.+?):\s+(\d+)\s*$").unwrap());
    re.captures_iter(md)
        .filter_map(|c| {
            let count: u32 = c[2].parse().ok()?;
            if count == 0 {
                return None;
            }
            Some(StatItem {
                name: module_zh(c[1].trim()).to_string(),
                count,
            })
        })
        .collect()
}

// ───────────────────────── 分类标签 ─────────────────────────

/// 条目开头若是已知模块名，翻成中文；否则按关键词归类。
fn tag_of(text: &str) -> String {
    if let Some(idx) = text.find(':') {
        let head = text[..idx].trim();
        if !head.is_empty() && head.len() <= 24 && !head.contains('.') {
            let zh = module_zh(head);
            if zh != head {
                return zh.to_string();
            }
        }
    }
    let low = text.to_lowercase();
    if low.starts_with("crash")
        || low.starts_with("crashes")
        || low.contains(" crash")
        || low.contains("crashes ")
        || low.contains("use-after-free")
        || low.contains("null pointer")
    {
        return "崩溃".into();
    }
    if low.starts_with("fix") || low.contains("regression") || low.contains("broken") {
        return "修复".into();
    }
    if low.starts_with("cleanup") {
        return "清理".into();
    }
    if low.starts_with("build") {
        return "构建".into();
    }
    "改动".into()
}

/// 模块名中英对照，未收录的原样返回
fn module_zh(name: &str) -> &str {
    const MAP: &[(&str, &str)] = &[
        ("Animation & Rigging", "动画与绑定"),
        ("Animation", "动画"),
        ("Assets", "资产"),
        ("Asset System", "资产"),
        ("Blender", "Blender"),
        ("Build", "构建"),
        ("Cleanup", "清理"),
        ("Compositor", "合成"),
        ("Core", "核心"),
        ("Cycles", "Cycles"),
        ("Cycles GPU", "Cycles"),
        ("EEVEE", "EEVEE"),
        ("Geometry Nodes", "几何节点"),
        ("Grease Pencil", "蜡笔铅笔"),
        ("GPU", "GPU"),
        ("Modeling", "建模"),
        ("Modeling & UV", "建模"),
        ("Nodes", "节点"),
        ("Nodes & Physics", "节点"),
        ("Pipeline", "管线"),
        ("Pipeline & IO", "管线"),
        ("Platforms & Builds", "构建"),
        ("Physics", "物理"),
        ("Python API", "Python"),
        ("Python", "Python"),
        ("Render & Cycles", "渲染"),
        ("Render", "渲染"),
        ("Rendering", "渲染"),
        ("RNA", "Python"),
        ("Sculpt", "雕刻"),
        ("Sculpt, Paint & Texture", "雕刻"),
        ("Sequencer", "序列器"),
        ("UI", "界面"),
        ("User Interface", "界面"),
        ("VFX & Video", "视频"),
        ("VSE", "序列器"),
        ("Viewport", "视口"),
        ("Viewport & EEVEE", "视口"),
    ];
    for (en, zh) in MAP {
        if name.eq_ignore_ascii_case(en) {
            return zh;
        }
    }
    name
}

// ───────────────────────── 主入口 ─────────────────────────

/// 抓取 `from → to` 的更新内容。任何失败都返回 `available: false`，不返回 Err。
pub fn fetch(series: &str, from: &str, to: &str, url: &str) -> Changelog {
    let agent = new_agent();
    let f = version_key(from);
    let t = version_key(to);

    // 第一级：逐条修复清单（最理想）
    if let Some(md) = fetch_md(&agent, series, "corrective_releases.md") {
        let groups: Vec<ChangelogGroup> = parse_corrective(&md)
            .into_iter()
            .filter(|r| {
                let v = version_key(&r.version);
                v > f && v <= t
            })
            .filter_map(|r| {
                if r.items.is_empty() {
                    return None;
                }
                let items = r
                    .items
                    .into_iter()
                    .map(|text| {
                        let tag = tag_of(&text);
                        ChangeItem { text, tag }
                    })
                    .collect::<Vec<_>>();
                Some(ChangelogGroup {
                    version: r.version,
                    items,
                })
            })
            .collect();

        if !groups.is_empty() {
            let total: u32 = groups.iter().map(|g| g.items.len() as u32).sum();
            return Changelog {
                available: true,
                mode: "patch".into(),
                version_from: from.into(),
                version_to: to.into(),
                total,
                groups,
                url: url.into(),
                ..Default::default()
            };
        }
    }

    // 第二级：系列概览（兼容性变更 + 模块修复统计）
    let mut cl = Changelog::empty(from, to, url, "");
    let mut any = false;

    if let Some(md) = fetch_md(&agent, series, "index.md") {
        let hs = parse_compatibility(&md);
        if !hs.is_empty() {
            cl.highlights = hs;
            any = true;
        }
    }
    if let Some(md) = fetch_md(&agent, series, "bugfixes.md") {
        let stats = parse_stats(md.as_str());
        if !stats.is_empty() {
            cl.total = stats.iter().map(|s| s.count).sum();
            cl.stats = stats;
            any = true;
        }
    }

    if any {
        cl.available = true;
        cl.mode = "series".into();
    } else {
        cl.message = "官方暂时没有这两个版本的更新说明".into();
    }
    cl
}

// ───────────────────────── 翻译（MyMemory） ─────────────────────────

/// 需要保护、不能被机器翻译改写的专有名词
const TERMS: &[&str] = &[
    "Geometry Nodes",
    "Grease Pencil",
    "Asset Browser",
    "Shape Keys",
    "Shape Key",
    "blend file",
    "Sequencer",
    "Viewport",
    "Compositor",
    "Vulkan",
    "OpenGL",
    "Windows",
    "Cycles",
    "EEVEE",
    "Python",
    "Linux",
    "macOS",
    "Metal",
    "glTF",
    "GPU",
    "CPU",
    "RNA",
    "VSE",
    ".blend",
];

fn translate_cache_file() -> PathBuf {
    cache_dir().join("translate.json")
}

fn translate_map() -> &'static Mutex<HashMap<String, String>> {
    static M: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    M.get_or_init(|| {
        let mut map = HashMap::new();
        if let Ok(text) = std::fs::read_to_string(translate_cache_file()) {
            if let Ok(v) = serde_json::from_str::<HashMap<String, String>>(&text) {
                map = v;
            }
        }
        Mutex::new(map)
    })
}

fn save_translations() {
    let Ok(map) = translate_map().lock() else { return };
    let Ok(text) = serde_json::to_string(&*map) else { return };
    let _ = std::fs::create_dir_all(cache_dir());
    let _ = std::fs::write(translate_cache_file(), text);
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 把术语替换成 `[[n]]` 占位符，防止被误译（实测 Cycles 会被译成「循环」）
fn mask_terms(text: &str) -> (String, Vec<(String, String)>) {
    let mut s = text.to_string();
    let mut saved: Vec<(String, String)> = Vec::new();
    for (i, term) in TERMS.iter().enumerate() {
        if s.contains(term) {
            let ph = format!("[[{}]]", i);
            s = s.replace(term, &ph);
            saved.push((ph, (*term).to_string()));
        }
    }
    (s, saved)
}

fn unmask_terms(text: &str, saved: &[(String, String)]) -> String {
    let mut s = text.to_string();
    for (ph, term) in saved {
        s = s.replace(ph, term);
    }
    // 兜底：翻译引擎偶尔把 [[0]] 拆开写成 "[ [0] ]"
    static SPLIT_RE: OnceLock<Regex> = OnceLock::new();
    let re = SPLIT_RE.get_or_init(|| Regex::new(r"\[\s*\[\s*(\d+)\s*\]\s*\]").unwrap());
    let mut fixed = String::with_capacity(s.len());
    let mut last = 0usize;
    for c in re.captures_iter(&s) {
        let m = c.get(0).unwrap();
        fixed.push_str(&s[last..m.start()]);
        let idx: usize = c[1].parse().unwrap_or(usize::MAX);
        match saved.iter().find(|(ph, _)| ph == &format!("[[{}]]", idx)) {
            Some((_, term)) => fixed.push_str(term),
            None => fixed.push_str(&s[m.start()..m.end()]),
        }
        last = m.end();
    }
    fixed.push_str(&s[last..]);
    fixed
}

/// 按句子边界切成不超过 `limit` 字符的片段（接口单次上限约 500 字符）
fn split_sentences(text: &str, limit: usize) -> Vec<String> {
    if text.chars().count() <= limit {
        return vec![text.to_string()];
    }
    let mut parts = Vec::new();
    let mut cur = String::new();
    for chunk in text.split_inclusive("; ") {
        for sub in chunk.split_inclusive(", ") {
            if cur.chars().count() + sub.chars().count() > limit && !cur.is_empty() {
                parts.push(cur.trim().to_string());
                cur.clear();
            }
            cur.push_str(sub);
        }
    }
    if !cur.trim().is_empty() {
        parts.push(cur.trim().to_string());
    }
    if parts.is_empty() {
        parts.push(text.to_string());
    }
    parts
}

/// 单条翻译：术语保护 → 分段请求 → 拼回 → 术语还原
fn translate_one(agent: &ureq::Agent, text: &str) -> Option<String> {
    let (masked, saved) = mask_terms(text);
    let parts = split_sentences(&masked, 460);
    let mut pieces = Vec::new();
    for p in parts {
        let url = format!("{}?q={}&langpair=en|zh-CN", TRANSLATE_API, urlencode(&p));
        let body = agent.get(&url).call().ok()?.into_string().ok()?;
        let v: serde_json::Value = serde_json::from_str(&body).ok()?;
        let t = v
            .get("responseData")
            .and_then(|d| d.get("translatedText"))
            .and_then(|t| t.as_str())?;
        let t = t.trim();
        if t.is_empty() || t.to_lowercase().contains("quota") {
            return None;
        }
        pieces.push(t.to_string());
    }
    if pieces.is_empty() {
        return None;
    }
    Some(unmask_terms(&pieces.join(""), &saved))
}

/// 批量翻译：命中磁盘缓存直接返回，其余 3 路并发请求。
/// 失败项返回 None（前端保留英文原文）。
pub fn translate(texts: &[String]) -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = vec![None; texts.len()];
    let mut todo: Vec<usize> = Vec::new();

    if let Ok(map) = translate_map().lock() {
        for (i, t) in texts.iter().enumerate() {
            match map.get(t) {
                Some(v) => out[i] = Some(v.clone()),
                None => todo.push(i),
            }
        }
    } else {
        todo = (0..texts.len()).collect();
    }
    if todo.is_empty() || texts.is_empty() {
        return out;
    }

    let agent = new_agent();
    let queue: Mutex<Vec<usize>> = Mutex::new(todo);
    let results: Mutex<Vec<(usize, Option<String>)>> = Mutex::new(Vec::new());

    std::thread::scope(|s| {
        for _ in 0..3 {
            let agent = &agent;
            let queue = &queue;
            let results = &results;
            s.spawn(move || loop {
                let idx = {
                    let mut q = match queue.lock() {
                        Ok(q) => q,
                        Err(_) => break,
                    };
                    if q.is_empty() {
                        break;
                    }
                    q.remove(0)
                };
                let zh = translate_one(agent, &texts[idx]);
                if let Ok(mut r) = results.lock() {
                    r.push((idx, zh));
                }
            });
        }
    });

    let done = results.into_inner().unwrap_or_default();
    let mut fresh: Vec<(String, String)> = Vec::new();
    for (idx, zh) in done {
        if let Some(zh) = zh {
            fresh.push((texts[idx].clone(), zh.clone()));
            out[idx] = Some(zh);
        }
    }
    if !fresh.is_empty() {
        if let Ok(mut map) = translate_map().lock() {
            for (k, v) in fresh {
                map.insert(k, v);
            }
        }
        save_translations();
    }
    out
}
