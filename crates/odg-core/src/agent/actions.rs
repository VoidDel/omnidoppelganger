//! Agent loop operations that run separate LLM requests or wait on subagents and user answers:
//! subagent delegation, `ask_user`, provider-backed search, context compaction, and guardian review.

use serde_json::{Value, json};
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::events::{Event, Reply};
use crate::llm::{Llm, LlmError, LlmRequest, StreamDelta};
use crate::policy::Mode;
use crate::providers;
use crate::session::{NewSession, derive_messages, transcript};
use crate::sync_ext::MutexExt;
use crate::tools::{self, ToolOutput};

use super::prompts::{GUARDIAN, SUMMARIZE, verdict};
use super::{Inner, Session, Status, Tuning};

/// How long a stopped turn waits for its subagents to stop too before it ends without them.
const SUBAGENT_STOP: std::time::Duration = std::time::Duration::from_secs(5);
/// Hard character ceiling on a persisted compaction summary so repeated compactions never snowball
/// into 20k+ character summaries that immediately re-trigger compaction.
pub(crate) const MAX_COMPACT_SUMMARY_CHARS: usize = 12_000;

/// Enforce an upper character bound on a compaction summary while keeping both the leading section
/// (user goals & decisions) and the trailing section (latest state & next steps) intact.
pub(crate) fn cap_compact_summary(summary: &str, max_chars: usize) -> String {
    let trimmed = summary.trim();
    let total = trimmed.chars().count();
    if total <= max_chars {
        return trimmed.to_string();
    }
    const MARKER: &str = "\n\n[... earlier intermediate details trimmed to stay within compaction budget ...]\n\n";
    let marker_len = MARKER.chars().count();
    let budget = max_chars.saturating_sub(marker_len);
    if budget < 64 {
        return trimmed.chars().take(max_chars).collect();
    }
    let head_budget = (budget * 2) / 5;
    let tail_budget = budget - head_budget;

    let head_byte = trimmed
        .char_indices()
        .nth(head_budget)
        .map_or(trimmed.len(), |(idx, _)| idx);
    let head_raw = &trimmed[..head_byte];
    let head = head_raw
        .rfind('\n')
        .filter(|&pos| pos >= head_raw.len() / 2)
        .map_or(head_raw, |pos| &head_raw[..pos])
        .trim_end();

    let tail_start_char = total.saturating_sub(tail_budget);
    let tail_byte = trimmed.char_indices().nth(tail_start_char).map_or(0, |(idx, _)| idx);
    let tail_raw = &trimmed[tail_byte..];
    let tail = tail_raw
        .find('\n')
        .filter(|&pos| pos < tail_raw.len() / 2)
        .map_or(tail_raw, |pos| &tail_raw[pos + 1..])
        .trim_start();

    format!("{head}{MARKER}{tail}")
}

const AUTO_TITLE_SYSTEM: &str = "\
You generate concise, descriptive titles for chat sessions.
Rules:
- Reply with ONLY the title text — no quotes, no markdown, no prefixes like \"Title:\" or \"标题：\", no trailing punctuation.
- Use the same language as the user's message.
- Keep it short: 4 to 14 Chinese characters, or 3 to 7 English words.
- Capture the user's concrete goal or topic, not generic filler.";

fn clip_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let mut out = String::new();
    for (idx, ch) in trimmed.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Normalize raw LLM output into a clean single-line session title.
pub(crate) fn sanitize_auto_title(raw: &str) -> Option<String> {
    let first_line = raw.lines().map(str::trim).find(|line| !line.is_empty())?;
    let mut s = first_line.trim_start_matches(['#', '-', '*', '>', '•', ' ']).trim();
    for prefix in [
        "Title:",
        "title:",
        "TITLE:",
        "Session title:",
        "标题:",
        "标题：",
        "会话标题:",
        "会话标题：",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
            break;
        }
    }
    // Strip trailing punctuation and matching outer quotes/brackets (e.g. `《标题》。` or `"Title!"`).
    fn trim_trailing_punct(text: &str) -> &str {
        text.trim_end_matches(['.', '。', '!', '！', '?', '？', ';', '；', ':', '：'])
            .trim()
    }
    s = trim_trailing_punct(s);
    for _ in 0..2 {
        let stripped = s
            .strip_prefix('"')
            .and_then(|t| t.strip_suffix('"'))
            .or_else(|| s.strip_prefix('\'').and_then(|t| t.strip_suffix('\'')))
            .or_else(|| s.strip_prefix('`').and_then(|t| t.strip_suffix('`')))
            .or_else(|| s.strip_prefix('“').and_then(|t| t.strip_suffix('”')))
            .or_else(|| s.strip_prefix('「').and_then(|t| t.strip_suffix('」')))
            .or_else(|| s.strip_prefix('《').and_then(|t| t.strip_suffix('》')));
        match stripped {
            Some(inner) => s = trim_trailing_punct(inner.trim()),
            None => break,
        }
    }
    let s = trim_trailing_punct(s);
    let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let truncated: String = collapsed.chars().take(36).collect();
    let final_title = truncated.trim().to_string();
    if final_title.is_empty() {
        None
    } else {
        Some(final_title)
    }
}

/// Pick the last completed turn to keep verbatim across compaction when there are at least two
/// completed turns since the previous compaction and that last turn fits comfortably (`<= window / 4`).
/// Returns `(event_index_of_kept_turn_start, kept_turn_number)`.
fn choose_retained_turn(events: &[crate::events::Envelope], context_window: u64) -> Option<(usize, u64)> {
    let since = events
        .iter()
        .rposition(|envelope| matches!(envelope.event, Event::ContextCompacted { .. }))
        .map_or(0, |idx| idx + 1);
    let mut completed: Vec<(u64, usize, u64)> = Vec::new();
    let mut active: Option<(u64, usize, bool, u64)> = None;
    let guess = |s: &str| s.len() as u64 / 3;
    for (offset, env) in events[since..].iter().enumerate() {
        let abs_idx = since + offset;
        match &env.event {
            Event::TurnStart { turn } => {
                active = Some((*turn, abs_idx, false, 0));
            }
            Event::UserMessage {
                text, images, files, ..
            } => {
                if let Some((_, _, _, ref mut est)) = active {
                    *est += guess(text)
                        + 1500 * images.len() as u64
                        + files
                            .iter()
                            .map(|f| guess(&crate::events::attached_text(f)))
                            .sum::<u64>();
                }
            }
            Event::AssistantMessage { content, .. } => {
                if let Some((_, _, ref mut spoke, ref mut est)) = active {
                    *spoke = true;
                    *est += guess(&Value::Array(content.clone()).to_string());
                }
            }
            Event::ToolResult { content, images, .. } => {
                if let Some((_, _, _, ref mut est)) = active {
                    *est += guess(content) + 1500 * images.len() as u64;
                }
            }
            Event::TurnEnd { reason, .. } => {
                if let Some((turn, start_idx, spoke, est)) = active.take()
                    && spoke
                    && reason == "completed"
                {
                    completed.push((turn, start_idx, est));
                }
            }
            _ => {}
        }
    }
    let active_est = active.map_or(0, |(_, _, _, est)| est);
    if completed.len() >= 2
        && let Some(&(turn, start_idx, est)) = completed.last()
        && est.saturating_add(active_est) <= context_window / 4
    {
        return Some((start_idx, turn));
    }
    if !completed.is_empty()
        && let Some((act_turn, act_start_idx, true, act_est)) = active
        && act_est <= context_window / 2
    {
        return Some((act_start_idx, act_turn));
    }
    None
}

fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// Maximum number of idle subagent sessions retained in `Inner::children` before evicting oldest idle entries.
/// Every subagent's full event log remains persisted on disk and can be reopened by session ID on demand.
const MAX_RETAINED_IDLE_CHILDREN: usize = 32;

impl<L: Llm> Inner<L> {
    /// Evict oldest idle subagent handles once `self.children` grows beyond [`MAX_RETAINED_IDLE_CHILDREN`],
    /// keeping active subagents and recently finished children in memory.
    fn prune_idle_children(&self) {
        let mut children = self.children.lock_unpoisoned();
        if children.len() <= MAX_RETAINED_IDLE_CHILDREN {
            return;
        }
        let mut idle_ids: Vec<(String, String)> = children
            .iter()
            .filter(|(_, child)| child.is_idle_tree())
            .map(|(id, child)| (child.summary().updated_at, id.clone()))
            .collect();
        idle_ids.sort();
        let excess = children.len().saturating_sub(MAX_RETAINED_IDLE_CHILDREN);
        for (_, id) in idle_ids.into_iter().take(excess) {
            children.remove(&id);
        }
    }

    /// Prepare a child before dispatch. A requested worktree must never silently fall back to shared files.
    fn spawn(
        self: &std::sync::Arc<Self>,
        task: &tools::DelegateTask,
        persona: Option<crate::plugins::SubagentPersona>,
        member: super::team::Member,
    ) -> Result<Session<L>, String> {
        let current = self.provider();
        let provider = task.provider.as_deref().unwrap_or(&current);
        let model = if let Some(id) = &task.provider {
            let known = providers::provider(id).ok_or_else(|| format!("Unknown provider: {id}"))?;
            if id == &current {
                task.model.clone().unwrap_or_else(|| self.model())
            } else {
                task.model
                    .clone()
                    .or_else(|| known.models.first().map(|(id, _)| id.to_string()))
                    .ok_or_else(|| format!("Specify a model for {provider}."))?
            }
        } else {
            task.model.clone().unwrap_or_else(|| self.model())
        };
        let effective_read_only = task.read_only || persona.as_ref().is_some_and(|p| p.read_only);
        if task.allow_delegate && (effective_read_only || persona.as_ref().is_some_and(|p| !p.tools.is_empty())) {
            return Err("Restricted agents cannot delegate.".into());
        }
        if task.worktree && self.mode() == Mode::Plan {
            return Err("Cannot create worktrees in plan mode.".into());
        }
        let isolated = if task.worktree {
            let root = self.store.root();
            let home = if root.ends_with("sessions") {
                root.parent().unwrap_or(root)
            } else {
                root
            };
            Some(crate::worktree::create(&self.workspace, &home.join("worktrees"))?)
        } else {
            None
        };
        let result = (|| {
            let new = NewSession {
                workspace: isolated.as_ref().map_or(&self.workspace, |(path, _)| path),
                provider,
                model: &model,
                parent: Some(&self.id),
                worktree: isolated
                    .as_ref()
                    .map(|(_, wt)| wt.clone())
                    .or_else(|| self.worktree.clone()),
                schedule: None,
                aside: None,
            };
            let log = self
                .store
                .create_subagent_with_remote(
                    new,
                    self.remote.clone(),
                    persona.as_ref().map(|p| p.name.clone()),
                    effective_read_only,
                )
                .map_err(|error| error.to_string())?;
            let root_user_messages: super::RootUserMessages = match &self.root_user_messages {
                Some(existing) => existing.clone(),
                None => {
                    let root = std::sync::Arc::downgrade(self);
                    std::sync::Arc::new(move || {
                        let Some(root) = root.upgrade() else { return Vec::new() };
                        let log = root.log.lock_unpoisoned();
                        log.events()
                            .iter()
                            .filter_map(|envelope| match &envelope.event {
                                Event::UserMessage { text, .. } => Some(text.clone()),
                                _ => None,
                            })
                            .collect()
                    })
                }
            };
            let child = Session::new_with_read_only(
                log,
                self.llm.clone(),
                self.tuning.clone(),
                self.services.clone(),
                self.events.clone(),
                self.runtime.clone(),
                effective_read_only,
                Some(root_user_messages),
                persona,
            )
            .map_err(|error| error.to_string())?;
            if let Some(mem_src) = self.memory.lock_unpoisoned().clone() {
                child.set_memory_source(mem_src);
            } else if let Some(mem_override) = self.cached_memory_prompt.lock_unpoisoned().clone() {
                child.set_memory_prompt_override(Some(mem_override));
            }
            if let Some(plugin_src) = self.plugins.lock_unpoisoned().clone() {
                child.set_plugin_source(plugin_src);
            }
            if let Some(bridge) = self.host_bridge.lock_unpoisoned().clone() {
                child.set_host_bridge(bridge);
            }
            if let Some(extra_skills) = self.extra_user_skills.lock_unpoisoned().clone() {
                child.set_extra_user_skills(Some(extra_skills));
            }
            let (mode, grants) = {
                let state = self.state.lock_unpoisoned();
                (state.mode, state.grants.clone())
            };
            // Never let a subagent inherit `Mode::Bypass` unless it is backed by a worktree.
            let effective_mode = if mode == Mode::Bypass && child.inner.worktree.is_none() {
                Mode::Auto
            } else {
                mode
            };
            {
                let mut state = child.inner.state.lock_unpoisoned();
                state.mode = effective_mode;
                state.grants = grants;
            }
            *child.inner.team.lock_unpoisoned() = Some(std::sync::Arc::new(member));
            child.rename(&task.name)?;
            if let Some(effort) = self.effort.lock_unpoisoned().clone() {
                child.set_effort(&effort)?;
            }
            self.children
                .lock_unpoisoned()
                .insert(child.id().to_string(), child.clone());
            Ok(child)
        })();
        if result.is_err()
            && let Some((_, wt)) = isolated
        {
            let _ = crate::worktree::remove(&wt);
        }
        result
    }

    /// Re-open or reuse an existing idle direct child subagent of this session for a follow-up task,
    /// preserving its conversation history and worktree while enforcing read-only & ownership invariants.
    fn resume_child(
        self: &std::sync::Arc<Self>,
        session_id: &str,
        task: &tools::DelegateTask,
        persona: Option<crate::plugins::SubagentPersona>,
        member: super::team::Member,
    ) -> Result<Session<L>, String> {
        let existing = self.children.lock_unpoisoned().get(session_id).cloned();
        let child = if let Some(child) = existing {
            if child.status() != Status::Idle {
                return Err(format!(
                    "Subagent `{session_id}` is still running; wait with `await_subagents` or stop it first."
                ));
            }
            if child.inner.read_only && task.allow_delegate {
                return Err("Restricted agents cannot delegate.".into());
            }
            if child.summary().archived {
                let _ = child.set_archived(false);
            }
            child
        } else {
            let log = self
                .store
                .open(session_id)
                .map_err(|error| format!("Cannot resume subagent `{session_id}`: {error}"))?;
            if crate::session::parent(log.events()) != Some(self.id.as_str()) {
                return Err(format!("Session `{session_id}` is not a child of this session."));
            }
            let was_read_only = crate::session::is_read_only(log.events());
            let effective_read_only = was_read_only || task.read_only || persona.as_ref().is_some_and(|p| p.read_only);
            if task.allow_delegate && (effective_read_only || persona.as_ref().is_some_and(|p| !p.tools.is_empty())) {
                return Err("Restricted agents cannot delegate.".into());
            }
            let root_user_messages: super::RootUserMessages = match &self.root_user_messages {
                Some(existing) => existing.clone(),
                None => {
                    let root = std::sync::Arc::downgrade(self);
                    std::sync::Arc::new(move || {
                        let Some(root) = root.upgrade() else { return Vec::new() };
                        let log = root.log.lock_unpoisoned();
                        log.events()
                            .iter()
                            .filter_map(|envelope| match &envelope.event {
                                Event::UserMessage { text, .. } => Some(text.clone()),
                                _ => None,
                            })
                            .collect()
                    })
                }
            };
            let child = Session::new_with_read_only(
                log,
                self.llm.clone(),
                self.tuning.clone(),
                self.services.clone(),
                self.events.clone(),
                self.runtime.clone(),
                effective_read_only,
                Some(root_user_messages),
                persona,
            )
            .map_err(|error| error.to_string())?;
            if let Some(mem_src) = self.memory.lock_unpoisoned().clone() {
                child.set_memory_source(mem_src);
            } else if let Some(mem_override) = self.cached_memory_prompt.lock_unpoisoned().clone() {
                child.set_memory_prompt_override(Some(mem_override));
            }
            if let Some(plugin_src) = self.plugins.lock_unpoisoned().clone() {
                child.set_plugin_source(plugin_src);
            }
            if let Some(bridge) = self.host_bridge.lock_unpoisoned().clone() {
                child.set_host_bridge(bridge);
            }
            if let Some(extra_skills) = self.extra_user_skills.lock_unpoisoned().clone() {
                child.set_extra_user_skills(Some(extra_skills));
            }
            self.children
                .lock_unpoisoned()
                .insert(child.id().to_string(), child.clone());
            child
        };
        let (mode, grants) = {
            let state = self.state.lock_unpoisoned();
            (state.mode, state.grants.clone())
        };
        let effective_mode = if mode == Mode::Bypass && child.inner.worktree.is_none() {
            Mode::Auto
        } else {
            mode
        };
        {
            let mut state = child.inner.state.lock_unpoisoned();
            state.mode = effective_mode;
            state.grants = grants;
        }
        *child.inner.team.lock_unpoisoned() = Some(std::sync::Arc::new(member));
        let _ = child.set_archived(false);
        Ok(child)
    }

    /// Build a bounded, provider-agnostic context digest from this peer's session log so a newly
    /// recruited teammate with `inherit_context: true` starts with the recruiter's discoveries
    /// without ever copying an in-flight/dangling `tool_use`.
    pub(super) fn build_inherited_context(&self, recruiter_name: &str) -> String {
        const MAX_CHARS: usize = 6000;
        let events = {
            let log = self.log.lock_unpoisoned();
            log.events().to_vec()
        };
        let mut lines = Vec::new();
        for env in &events {
            match &env.event {
                Event::UserMessage { text, .. } => {
                    let short: String = text
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(400)
                        .collect();
                    if !short.is_empty() {
                        lines.push(format!("[Task] {short}"));
                    }
                }
                Event::AssistantMessage { content, .. } => {
                    let prose: String = content
                        .iter()
                        .filter(|b| b["type"] == "text")
                        .filter_map(|b| b["text"].as_str())
                        .collect::<Vec<_>>()
                        .join(" ");
                    let compact: String = prose
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(500)
                        .collect();
                    if !compact.is_empty() {
                        lines.push(format!("[{recruiter_name}] {compact}"));
                    }
                }
                Event::ToolResult {
                    tool,
                    is_error,
                    meta,
                    content,
                    ..
                } if matches!(
                    tool.as_str(),
                    "edit_file" | "write_file" | "delete_file" | "move_file" | "run_command" | "team_board"
                ) =>
                {
                    let detail = meta
                        .get("file")
                        .and_then(Value::as_str)
                        .map(|f| format!("{tool}({f})"))
                        .unwrap_or_else(|| {
                            let snippet: String = content
                                .split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" ")
                                .chars()
                                .take(160)
                                .collect();
                            format!("{tool}: {snippet}")
                        });
                    lines.push(format!("[Tool{}] {detail}", if *is_error { " error" } else { "" }));
                }
                _ => {}
            }
        }
        // Keep the most recent entries within the character budget.
        let mut kept = Vec::new();
        let mut total = 0usize;
        for line in lines.into_iter().rev() {
            let len = line.chars().count() + 1;
            if total + len > MAX_CHARS && !kept.is_empty() {
                break;
            }
            total += len;
            kept.push(line);
        }
        kept.reverse();
        if kept.is_empty() {
            return String::new();
        }
        format!(
            "<inherited_context from=\"{recruiter_name}\">\n{}\n</inherited_context>",
            kept.join("\n")
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_subagent_report(
        &self,
        tool_use_id: &str,
        name: &str,
        agent_tag: Option<&str>,
        resumed: bool,
        elapsed_ms: u64,
        child: &Session<L>,
        retire_summary: Option<String>,
    ) -> (bool, Vec<String>, Value) {
        if let Some(member) = child.inner.team.lock_unpoisoned().take() {
            member.depart();
        }
        let child_events = child.snapshot();
        let (said, reason, error) = crate::session::report(&child_events);
        let completed = reason == "completed";
        let note = match reason.as_str() {
            "completed" => String::new(),
            "running" => "[This subagent was still working when the turn was stopped.]\n".to_string(),
            other => format!(
                "[This subagent stopped before finishing ({}); what follows is the last thing it said.]\n",
                error.as_deref().unwrap_or(other)
            ),
        };
        let said = if said.trim().is_empty() {
            retire_summary
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "(it said nothing)".to_string())
        } else {
            said
        };
        let summary_excerpt = {
            let compact = said.split_whitespace().collect::<Vec<_>>().join(" ");
            if compact.is_empty() || compact == "(it said nothing)" {
                None
            } else {
                let mut excerpt: String = compact.chars().take(220).collect();
                if compact.chars().count() > 220 {
                    excerpt.push('…');
                }
                Some(excerpt)
            }
        };
        let changed_files = {
            let mut touched: std::collections::HashSet<String> = std::collections::HashSet::new();
            for env in &child_events {
                match &env.event {
                    Event::FilesMade { files, .. } => {
                        for file in files {
                            touched.insert(file.clone());
                        }
                    }
                    Event::ToolResult {
                        is_error: false,
                        meta,
                        tool,
                        ..
                    } if matches!(
                        tool.as_str(),
                        "edit_file" | "write_file" | "delete_file" | "move_file" | "generate_image"
                    ) =>
                    {
                        if let Some(file) = meta.get("file").and_then(Value::as_str) {
                            touched.insert(file.to_string());
                        }
                    }
                    _ => {}
                }
            }
            touched.len()
        };
        let attr = match agent_tag {
            Some(a) => format!("name=\"{name}\" session=\"{}\" agent=\"{a}\"", child.id()),
            None => format!("name=\"{name}\" session=\"{}\"", child.id()),
        };
        let mut parts = vec![format!("<subagent {attr}>\n{note}{said}\n</subagent>")];
        let mut entry = json!({ "session": child.id(), "name": name, "reason": reason });
        entry["provider"] = json!(child.inner.provider());
        entry["model"] = json!(child.inner.model());
        entry["elapsed_ms"] = json!(elapsed_ms);
        if resumed {
            entry["resumed"] = json!(true);
        }
        if let Some(summary) = &summary_excerpt {
            entry["summary"] = json!(summary);
        }
        if changed_files > 0 {
            entry["changed_files"] = json!(changed_files);
        }
        let own_branch = child
            .worktree()
            .filter(|wt| Some(*wt) != self.worktree.as_ref())
            .map(|wt| wt.branch.clone());
        if let Some(wt) = child.worktree().filter(|wt| Some(*wt) != self.worktree.as_ref()) {
            entry["branch"] = json!(wt.branch);
            parts.push(format!(
                "Independent branch {} in {}. Review before merging with odg --land {}.",
                wt.branch,
                wt.checkout,
                child.id()
            ));
        }
        if let Some(a) = agent_tag {
            entry["agent"] = json!(a);
        }
        let _ = self.append(Event::SubagentFinished {
            tool_use_id: tool_use_id.to_string(),
            session: child.id().to_string(),
            name: name.to_string(),
            reason,
            summary: summary_excerpt,
            changed_files: (changed_files > 0).then_some(changed_files),
            branch: own_branch,
            elapsed_ms: Some(elapsed_ms),
        });
        (completed, parts, entry)
    }

    /// Put the agent's questions to the user and wait for the answers: for good where the user is
    /// taken to be there, for `approval_wait` in auto and bypass mode, where nobody may be. `None` when
    /// the turn was stopped meanwhile.
    pub(super) async fn ask_user(
        &self,
        tool_use_id: &str,
        input: &Value,
        tuning: &Tuning,
        cancel: &CancellationToken,
    ) -> Result<Option<ToolOutput>, String> {
        if self.parent.is_some() {
            return Ok(Some(ToolOutput::error(
                "A subagent cannot ask the user. Decide yourself, and say in your report what you decided and why.",
            )));
        }
        let questions = match tools::questions(input) {
            Ok(questions) => questions,
            Err(message) => return Ok(Some(ToolOutput::error(message))),
        };
        let (sender, receiver) = oneshot::channel();
        self.state
            .lock_unpoisoned()
            .questions
            .insert(tool_use_id.to_string(), sender);
        let wait = tuning
            .approval_wait
            .filter(|_| matches!(self.mode(), Mode::Auto | Mode::Bypass));
        let expires_at =
            wait.map(|wait| (chrono::Utc::now() + wait).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        self.append(Event::QuestionAsked {
            tool_use_id: tool_use_id.to_string(),
            questions: questions.clone(),
            expires_at,
        })?;
        self.set_status(Status::WaitingApproval);
        let (answers, timed_out) = tokio::select! {
            answers = receiver => (answers.unwrap_or(None), false),
            () = cancel.cancelled() => {
                self.state.lock_unpoisoned().questions.remove(tool_use_id);
                self.set_status(Status::Running);
                return Ok(None);
            }
            () = async { match wait { Some(wait) => tokio::time::sleep(wait).await, None => std::future::pending().await } } => (None, true),
        };
        if timed_out {
            // An answer arriving now finds nothing waiting for it.
            self.state.lock_unpoisoned().questions.remove(tool_use_id);
        }
        self.set_status(Status::Running);
        let declined = answers.is_none() && !timed_out;
        let mut answers = answers.unwrap_or_default();
        answers.resize(questions.len(), Reply::default());
        let answers = if answers.iter().all(Reply::is_empty) {
            Vec::new()
        } else {
            answers
        };
        self.append(Event::QuestionAnswered {
            tool_use_id: tool_use_id.to_string(),
            answers: answers.clone(),
            declined,
            timed_out,
        })?;
        let content = tools::answered(
            &questions,
            &answers,
            declined,
            timed_out.then(|| wait.map_or(0, |wait| wait.as_secs())),
        );
        Ok(Some(ToolOutput {
            content,
            is_error: false,
            meta: Value::Null,
            images: Vec::new(),
        }))
    }

    /// Search the web through the session's own provider and model, with the provider's search tool, in a request of
    /// its own; see [`crate::provider_search`]. What it cost is kept with the result. `None` when the turn was stopped.
    pub(super) async fn search_with_provider(&self, input: &Value, cancel: &CancellationToken) -> Option<ToolOutput> {
        let (provider, model) = (self.provider(), self.model());
        let query = input["query"].as_str().unwrap_or_default();
        let mut request = match crate::provider_search::request(&provider, &self.id, &model, query, input) {
            Ok(request) => request,
            Err(message) => return Some(ToolOutput::error(message)),
        };
        let kind = providers::kind_id(&provider);
        let max_rounds = if kind == "moonshot" { 3 } else { 1 };
        let mut last_turn = None;
        for round in 0..max_rounds {
            let (sender, mut receiver) = unbounded_channel::<StreamDelta>();
            // What the searching model writes is not the agent's: it is not shown as it comes.
            let discard = async { while receiver.recv().await.is_some() {} };
            let (result, ()) = tokio::join!(self.llm.stream(request.clone(), sender, cancel.clone()), discard);
            let turn = match result {
                Err(LlmError::Cancelled) => return None,
                Err(error) => return Some(ToolOutput::error(format!("The search through {kind} failed: {error}"))),
                Ok(turn) => turn,
            };
            // Moonshot's `$web_search` builtin_function runs in two rounds: the model emits a `$web_search`
            // tool_use, and echoing its arguments back in a `tool_result` lets Moonshot execute the search.
            if kind == "moonshot" && round + 1 < max_rounds && turn.stop_reason.as_deref() == Some("tool_use") {
                let web_calls: Vec<Value> = turn
                    .content
                    .iter()
                    .filter(|b| b["type"] == "tool_use" && b["name"] == "$web_search")
                    .map(|b| {
                        let content = b["arguments"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| b["input"].to_string());
                        json!({
                            "type": "tool_result",
                            "tool_use_id": b["id"],
                            "content": content,
                        })
                    })
                    .collect();
                if !web_calls.is_empty() {
                    request
                        .messages
                        .push(json!({ "role": "assistant", "content": turn.content }));
                    request.messages.push(json!({ "role": "user", "content": web_calls }));
                    continue;
                }
            }
            last_turn = Some(turn);
            break;
        }
        let turn = last_turn?;
        let mut output = crate::provider_search::results(&turn, query.trim(), input, kind, &model);
        if let Some(tokens) = providers::tokens(&provider, &turn.usage) {
            output.meta["tokens"] = json!(tokens);
        }
        Some(output)
    }

    /// Run `delegate`: set off a subagent for each task, wait until all have
    /// finished, and hand back what each reported. Stopping this turn stops them.
    pub(super) async fn delegate(
        self: &std::sync::Arc<Self>,
        tool_use_id: &str,
        input: &Value,
        cancel: &CancellationToken,
    ) -> Result<ToolOutput, String> {
        if !self.can_delegate() {
            return Ok(ToolOutput::error("A subagent cannot delegate. Do the task yourself."));
        }
        let tasks = match tools::delegate_tasks(input) {
            Ok(tasks) => tasks,
            Err(message) => return Ok(ToolOutput::error(message)),
        };
        let background = input["background"] == true;
        let self_managing = input["self_managing"] == true;
        let max_agents = input.get("max_agents").and_then(Value::as_u64).map(|n| n as usize);
        let tasks_len = tasks.len();
        let parent_team = self.team.lock_unpoisoned().clone();
        let remaining = parent_team.as_ref().and_then(|member| member.budget.as_deref());
        let launch = match super::team::batch_with_options(&tasks, remaining, self_managing, max_agents) {
            Ok(launch) => launch,
            Err(e) => return Ok(ToolOutput::error(e)),
        };
        let team_hub = launch.hub;
        let members = launch.members;
        let available_personas = crate::plugins::active_subagents(&self.discovered_plugins());
        struct StartedDelegate<L: crate::llm::Llm> {
            name: String,
            agent: Option<String>,
            task: String,
            resumed: bool,
            sent: bool,
            child: Result<Session<L>, String>,
            recruited_by: Option<String>,
        }
        // Each task with its subagent, or why it could not be started.
        let mut started: Vec<StartedDelegate<L>> = Vec::new();
        for (task, member) in tasks.into_iter().zip(members) {
            if cancel.is_cancelled() {
                break;
            }
            let resolved_persona = match &task.agent {
                Some(wanted) => match available_personas
                    .iter()
                    .find(|p| p.name.eq_ignore_ascii_case(wanted))
                    .cloned()
                {
                    Some(p) => Ok(Some(p)),
                    None => {
                        let known: Vec<&str> = available_personas.iter().map(|p| p.name.as_str()).collect();
                        Err(if known.is_empty() {
                            format!("Unknown subagent persona `{wanted}` (no plugin subagents are active).")
                        } else {
                            format!(
                                "Unknown subagent persona `{wanted}`. Active plugin subagents: {}.",
                                known.join(", ")
                            )
                        })
                    }
                },
                None => Ok(None),
            };
            let agent_tag = resolved_persona
                .as_ref()
                .ok()
                .and_then(|p| p.as_ref().map(|p| p.name.clone()))
                .or_else(|| task.agent.clone());
            let resumed = task.resume_session.is_some();
            let child = match resolved_persona {
                Err(e) => Err(e),
                Ok(persona) => {
                    let owner = self.clone();
                    let spec = task.clone();
                    tokio::task::spawn_blocking(move || match spec.resume_session.as_deref() {
                        Some(sid) => owner.resume_child(sid, &spec, persona, member),
                        None => owner.spawn(&spec, persona, member),
                    })
                    .await
                    .map_err(|e| e.to_string())
                    .and_then(|result| result)
                }
            };
            if let Ok(child) = &child {
                let own_branch = child
                    .worktree()
                    .filter(|wt| Some(*wt) != self.worktree.as_ref())
                    .map(|wt| wt.branch.clone());
                team_hub.set_member_meta(&task.name, child.id().to_string(), own_branch);
                self.append(Event::SubagentStarted {
                    tool_use_id: tool_use_id.to_string(),
                    session: child.id().to_string(),
                    name: task.name.clone(),
                    agent: agent_tag.clone(),
                })?;
            }
            started.push(StartedDelegate {
                task: task.task,
                name: task.name,
                agent: agent_tag,
                resumed,
                sent: false,
                child,
                recruited_by: None,
            });
        }
        // Prepare every checkout before any agent can modify the source or contact its peers.
        let batch_started_at = std::time::Instant::now();
        let recruited_entries: std::sync::Arc<std::sync::Mutex<Vec<StartedDelegate<L>>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));

        if self_managing {
            let root_weak = std::sync::Arc::downgrade(self);
            let tid = tool_use_id.to_string();
            let personas_for_hook = available_personas.clone();
            let recruited_store = recruited_entries.clone();
            let hub_for_bg = team_hub.clone();
            let is_bg = background;
            let hook: super::team::RecruiterFn = std::sync::Arc::new(move |req| {
                let root_weak = root_weak.clone();
                let tid = tid.clone();
                let personas = personas_for_hook.clone();
                let recruited_store = recruited_store.clone();
                let hub_for_bg = hub_for_bg.clone();
                Box::pin(async move {
                    let Some(root) = root_weak.upgrade() else {
                        return Err("Root session is no longer active.".into());
                    };
                    let persona = match &req.agent {
                        Some(wanted) => match personas.iter().find(|p| p.name.eq_ignore_ascii_case(wanted)).cloned() {
                            Some(p) => Some(p),
                            None => return Err(format!("Unknown subagent persona `{wanted}`.")),
                        },
                        None => None,
                    };
                    let agent_tag = persona.as_ref().map(|p| p.name.clone()).or(req.agent.clone());
                    let task_spec = tools::DelegateTask {
                        provider: None,
                        model: None,
                        worktree: req.worktree,
                        allow_delegate: false,
                        name: req.name.clone(),
                        task: req.task.clone(),
                        agent: agent_tag.clone(),
                        read_only: req.read_only,
                        resume_session: None,
                    };
                    let owner = root.clone();
                    let member = req.member;
                    let child = tokio::task::spawn_blocking(move || owner.spawn(&task_spec, persona, member))
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|r| r)?;
                    let own_branch = child
                        .worktree()
                        .filter(|wt| Some(*wt) != root.worktree.as_ref())
                        .map(|wt| wt.branch.clone());
                    let sid = child.id().to_string();
                    let _ = root.append(Event::SubagentStarted {
                        tool_use_id: tid.clone(),
                        session: sid.clone(),
                        name: req.name.clone(),
                        agent: agent_tag.clone(),
                    });
                    let prompt_text = match req.inherited_context.filter(|c| !c.is_empty()) {
                        Some(ctx) => format!("{ctx}\n\n[Recruited by {}]\n{}", req.recruiter_name, req.task),
                        None => format!("[Recruited by {}]\n{}", req.recruiter_name, req.task),
                    };
                    child.send(prompt_text);
                    if is_bg {
                        root.bg_subagents.lock_unpoisoned().push(super::BgSubagent {
                            tool_use_id: tid,
                            name: req.name.clone(),
                            agent: agent_tag,
                            resumed: false,
                            started_at: std::time::Instant::now(),
                            child,
                            team_hub: Some(hub_for_bg),
                        });
                    } else {
                        recruited_store.lock_unpoisoned().push(StartedDelegate {
                            name: req.name.clone(),
                            agent: agent_tag,
                            task: String::new(),
                            resumed: false,
                            sent: true,
                            child: Ok(child),
                            recruited_by: Some(req.recruiter_name),
                        });
                    }
                    Ok(super::team::RecruitedPeer {
                        session_id: sid,
                        branch: own_branch,
                    })
                })
            });
            team_hub.set_recruiter(hook);
        }

        for item in &mut started {
            if let Ok(child) = &item.child {
                if !cancel.is_cancelled() {
                    child.send(std::mem::take(&mut item.task));
                    item.sent = true;
                } else {
                    // Cancelled before this subagent ever started: clean up any freshly created
                    // unused worktree and drop its handle so cancelled spawns never leak checkouts.
                    if !item.resumed
                        && let Some(wt) = child
                            .worktree()
                            .filter(|wt| Some(*wt) != self.worktree.as_ref())
                            .cloned()
                    {
                        let _ = crate::worktree::remove(&wt);
                    }
                    self.children.lock_unpoisoned().remove(child.id());
                }
            }
        }
        let sent_count = started.iter().filter(|item| item.sent).count();
        if let Some(left) = remaining {
            let unused = tasks_len.saturating_sub(sent_count);
            if unused > 0 {
                left.fetch_add(unused, std::sync::atomic::Ordering::AcqRel);
            }
        }
        if background {
            let mut launched_lines = Vec::new();
            let mut agents = Vec::new();
            let mut bg = self.bg_subagents.lock_unpoisoned();
            for item in started {
                match item.child {
                    Ok(child) if item.sent => {
                        let own_branch = child
                            .worktree()
                            .filter(|wt| Some(*wt) != self.worktree.as_ref())
                            .map(|wt| wt.branch.clone());
                        let mut entry = json!({
                            "session": child.id(),
                            "name": item.name,
                            "reason": "running",
                            "provider": child.inner.provider(),
                            "model": child.inner.model(),
                        });
                        if item.resumed {
                            entry["resumed"] = json!(true);
                        }
                        if let Some(b) = &own_branch {
                            entry["branch"] = json!(b);
                        }
                        if let Some(a) = &item.agent {
                            entry["agent"] = json!(a);
                        }
                        launched_lines.push(format!(
                            "- `{}` (session `{}`{})",
                            item.name,
                            child.id(),
                            own_branch
                                .as_deref()
                                .map_or(String::new(), |b| format!(", branch `{b}`"))
                        ));
                        agents.push(entry);
                        bg.push(super::BgSubagent {
                            tool_use_id: tool_use_id.to_string(),
                            name: item.name,
                            agent: item.agent,
                            resumed: item.resumed,
                            started_at: batch_started_at,
                            child,
                            team_hub: Some(team_hub.clone()),
                        });
                    }
                    Ok(_) => {
                        launched_lines.push(format!("- `{}` (cancelled before start)", item.name));
                        agents.push(json!({ "name": item.name, "reason": "cancelled" }));
                    }
                    Err(error) => {
                        launched_lines.push(format!("- `{}` (failed to start: {error})", item.name));
                        let mut entry =
                            json!({ "session": Value::Null, "name": item.name, "reason": "error", "error": error });
                        if let Some(a) = &item.agent {
                            entry["agent"] = json!(a);
                        }
                        agents.push(entry);
                    }
                }
            }
            drop(bg);
            return Ok(ToolOutput {
                content: format!(
                    "Started {sent_count} background subagent(s){}. Call `await_subagents` to collect their reports or `stop_subagent` to cancel one:\n{}",
                    if self_managing {
                        " in self-managing team mode"
                    } else {
                        ""
                    },
                    launched_lines.join("\n")
                ),
                is_error: sent_count == 0,
                meta: json!({ "background": true, "self_managing": self_managing, "agents": agents }),
                images: Vec::new(),
            });
        }

        // Wait until all initial AND dynamically recruited peers are idle, or cancel them all together.
        let snapshot_children = |initial: &[StartedDelegate<L>]| -> Vec<Session<L>> {
            let mut list: Vec<Session<L>> = initial
                .iter()
                .filter(|item| item.sent)
                .filter_map(|item| item.child.as_ref().ok().cloned())
                .collect();
            let extra = recruited_entries.lock_unpoisoned();
            for item in extra.iter() {
                if item.sent
                    && let Ok(c) = &item.child
                {
                    list.push(c.clone());
                }
            }
            list
        };
        let all_idle = async {
            loop {
                let live = snapshot_children(&started);
                let busy: Vec<Session<L>> = live.into_iter().filter(|c| c.status() != Status::Idle).collect();
                if busy.is_empty() {
                    break;
                }
                for child in &busy {
                    child.wait_idle().await;
                }
            }
        };
        tokio::select! {
            () = all_idle => {}
            () = cancel.cancelled() => {
                team_hub.clear_recruiter();
                let live = snapshot_children(&started);
                for child in &live {
                    child.cancel();
                }
                // Each stops once what it is doing returns; one that will not is left to finish on its own.
                let stopped = async {
                    for child in &live {
                        child.wait_idle().await;
                    }
                };
                let _ = tokio::time::timeout(SUBAGENT_STOP, stopped).await;
            }
        }
        team_hub.clear_recruiter();
        {
            let mut extra = recruited_entries.lock_unpoisoned();
            started.append(&mut *extra);
        }

        let mut parts = Vec::new();
        let mut agents = Vec::new();
        let mut finished = 0;
        let elapsed_ms = batch_started_at.elapsed().as_millis() as u64;
        for StartedDelegate {
            name,
            agent: agent_tag,
            resumed,
            sent,
            child,
            recruited_by,
            ..
        } in &started
        {
            match child {
                Ok(child) if *sent => {
                    let (completed, mut item_parts, mut entry) = self.collect_subagent_report(
                        tool_use_id,
                        name,
                        agent_tag.as_deref(),
                        *resumed,
                        elapsed_ms,
                        child,
                        team_hub.retire_summary(name),
                    );
                    if let Some(by) = recruited_by {
                        entry["recruited_by"] = json!(by);
                    }
                    if completed {
                        finished += 1;
                    }
                    parts.append(&mut item_parts);
                    agents.push(entry);
                }
                Ok(_) => {
                    parts.push(format!(
                        "<subagent name=\"{name}\">\n[Cancelled before this subagent started.]\n</subagent>"
                    ));
                    agents.push(json!({ "name": name, "reason": "cancelled" }));
                }
                Err(error) => {
                    parts.push(format!(
                        "<subagent name=\"{name}\">\n[This subagent could not be started: {error}]\n</subagent>"
                    ));
                    let mut entry = json!({ "session": Value::Null, "name": name, "reason": "error", "error": error });
                    if let Some(a) = agent_tag {
                        entry["agent"] = json!(a);
                    }
                    agents.push(entry);
                }
            }
        }
        if let Some(board_digest) = team_hub.board_summary() {
            parts.push(board_digest);
        }
        self.prune_idle_children();
        Ok(ToolOutput {
            content: parts.join("\n\n"),
            is_error: finished == 0,
            meta: json!({ "self_managing": self_managing, "agents": agents }),
            images: Vec::new(),
        })
    }

    /// Wait for background subagents launched via `delegate(background: true)` and return their reports.
    pub(super) async fn await_subagents(
        &self,
        input: &Value,
        cancel: &CancellationToken,
    ) -> Result<ToolOutput, String> {
        let wanted: Option<std::collections::HashSet<String>> = input
            .get("sessions")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .filter(|set: &std::collections::HashSet<String>| !set.is_empty());
        let timeout_secs = input
            .get("timeout_secs")
            .and_then(Value::as_u64)
            .map(|s| s.clamp(1, 600));

        let targets: Vec<Session<L>> = {
            let bg = self.bg_subagents.lock_unpoisoned();
            bg.iter()
                .filter(|item| wanted.as_ref().is_none_or(|w| w.contains(item.child.id())))
                .map(|item| item.child.clone())
                .collect()
        };
        if targets.is_empty() {
            return Ok(ToolOutput::ok(
                "No pending background subagents match the request.".to_string(),
                json!({ "agents": [] }),
            ));
        }

        let wait_bg = async {
            loop {
                let busy: Vec<Session<L>> = {
                    let bg = self.bg_subagents.lock_unpoisoned();
                    bg.iter()
                        .filter(|item| wanted.as_ref().is_none_or(|w| w.contains(item.child.id())))
                        .filter(|item| item.child.status() != Status::Idle)
                        .map(|item| item.child.clone())
                        .collect()
                };
                if busy.is_empty() {
                    break;
                }
                for child in &busy {
                    child.wait_idle().await;
                }
            }
        };
        let cancel_bg = async {
            let live: Vec<Session<L>> = {
                let bg = self.bg_subagents.lock_unpoisoned();
                bg.iter()
                    .filter(|item| wanted.as_ref().is_none_or(|w| w.contains(item.child.id())))
                    .map(|item| {
                        if let Some(hub) = &item.team_hub {
                            hub.clear_recruiter();
                        }
                        item.child.clone()
                    })
                    .collect()
            };
            for child in &live {
                child.cancel();
            }
            let _ = tokio::time::timeout(SUBAGENT_STOP, async {
                for child in &live {
                    child.wait_idle().await;
                }
            })
            .await;
        };
        let timed_out = match timeout_secs {
            Some(secs) => {
                tokio::select! {
                    () = wait_bg => false,
                    () = tokio::time::sleep(std::time::Duration::from_secs(secs)) => true,
                    () = cancel.cancelled() => {
                        cancel_bg.await;
                        false
                    }
                }
            }
            None => {
                tokio::select! {
                    () = wait_bg => false,
                    () = cancel.cancelled() => {
                        cancel_bg.await;
                        false
                    }
                }
            }
        };

        let mut completed_items = Vec::new();
        let mut still_running = Vec::new();
        {
            let mut bg = self.bg_subagents.lock_unpoisoned();
            let mut kept = Vec::new();
            for item in bg.drain(..) {
                let matches = wanted.as_ref().is_none_or(|w| w.contains(item.child.id()));
                if matches && item.child.status() == Status::Idle {
                    completed_items.push(item);
                } else {
                    if matches {
                        still_running.push((item.name.clone(), item.child.id().to_string()));
                    }
                    kept.push(item);
                }
            }
            *bg = kept;
        }

        let mut parts = Vec::new();
        let mut agents = Vec::new();
        let mut finished = 0usize;
        let mut seen_hubs: Vec<std::sync::Arc<super::team::TeamHub>> = Vec::new();
        for item in completed_items {
            let elapsed_ms = item.started_at.elapsed().as_millis() as u64;
            let retire_summary = item.team_hub.as_ref().and_then(|h| h.retire_summary(&item.name));
            if let Some(h) = &item.team_hub
                && !seen_hubs.iter().any(|existing| std::sync::Arc::ptr_eq(existing, h))
            {
                seen_hubs.push(h.clone());
            }
            let (ok, mut item_parts, entry) = self.collect_subagent_report(
                &item.tool_use_id,
                &item.name,
                item.agent.as_deref(),
                item.resumed,
                elapsed_ms,
                &item.child,
                retire_summary,
            );
            if ok {
                finished += 1;
            }
            parts.append(&mut item_parts);
            agents.push(entry);
        }
        for (name, sid) in &still_running {
            parts.push(format!(
                "<subagent name=\"{name}\" session=\"{sid}\">\n[Still running after timeout; call `await_subagents` again or `stop_subagent`.]\n</subagent>"
            ));
            agents.push(json!({ "session": sid, "name": name, "reason": "running" }));
        }
        if still_running.is_empty() {
            for hub in &seen_hubs {
                hub.clear_recruiter();
                if let Some(board_digest) = hub.board_summary() {
                    parts.push(board_digest);
                }
            }
        }
        self.prune_idle_children();
        Ok(ToolOutput {
            content: parts.join("\n\n"),
            is_error: finished == 0 && still_running.is_empty(),
            meta: json!({ "agents": agents, "timed_out": timed_out }),
            images: Vec::new(),
        })
    }

    /// Cancel a single running child subagent without interrupting the parent turn or sibling subagents.
    pub(super) async fn stop_subagent(&self, input: &Value) -> ToolOutput {
        let session_id = input["session"].as_str().map(str::trim).unwrap_or_default();
        if session_id.is_empty() {
            return ToolOutput::error("`session` is required.");
        }
        let target = self.children.lock_unpoisoned().get(session_id).cloned();
        let Some(child) = target else {
            return ToolOutput::error(format!("No active child subagent with session `{session_id}`."));
        };
        child.cancel();
        let _ = tokio::time::timeout(SUBAGENT_STOP, child.wait_idle()).await;
        if let Some(member) = child.inner.team.lock_unpoisoned().take() {
            member.depart();
        }
        let removed_bg = {
            let mut bg = self.bg_subagents.lock_unpoisoned();
            bg.iter()
                .position(|item| item.child.id() == session_id)
                .map(|pos| bg.remove(pos))
        };
        if let Some(item) = removed_bg {
            let elapsed_ms = item.started_at.elapsed().as_millis() as u64;
            let retire_summary = item.team_hub.as_ref().and_then(|h| h.retire_summary(&item.name));
            let (_, parts, entry) = self.collect_subagent_report(
                &item.tool_use_id,
                &item.name,
                item.agent.as_deref(),
                item.resumed,
                elapsed_ms,
                &item.child,
                retire_summary,
            );
            self.prune_idle_children();
            return ToolOutput::ok(
                format!(
                    "Stopped subagent `{}` (`{session_id}`).\n\n{}",
                    item.name,
                    parts.join("\n\n")
                ),
                json!({ "session": session_id, "stopped": true, "agents": [entry] }),
            );
        }
        self.prune_idle_children();
        ToolOutput::ok(
            format!("Stopped subagent `{session_id}`."),
            json!({ "session": session_id, "stopped": true }),
        )
    }

    /// Ensure no background subagent is left dangling when a parent turn finishes or is cancelled.
    pub(super) async fn drain_bg_subagents(&self, cancelled: bool) {
        let pending: Vec<super::BgSubagent<L>> = std::mem::take(&mut *self.bg_subagents.lock_unpoisoned());
        if pending.is_empty() {
            return;
        }
        for item in &pending {
            if let Some(hub) = &item.team_hub {
                hub.clear_recruiter();
            }
        }
        if cancelled {
            for item in &pending {
                item.child.cancel();
            }
        }
        let wait_all = async {
            for item in &pending {
                item.child.wait_idle().await;
            }
        };
        let _ = tokio::time::timeout(SUBAGENT_STOP, wait_all).await;
        for item in pending {
            if item.child.status() != Status::Idle {
                item.child.cancel();
            }
            let elapsed_ms = item.started_at.elapsed().as_millis() as u64;
            let retire_summary = item.team_hub.as_ref().and_then(|h| h.retire_summary(&item.name));
            let _ = self.collect_subagent_report(
                &item.tool_use_id,
                &item.name,
                item.agent.as_deref(),
                item.resumed,
                elapsed_ms,
                &item.child,
                retire_summary,
            );
        }
        self.prune_idle_children();
    }

    /// Replace the conversation by a summary the model writes of it. The
    /// request is the conversation itself with the question added, which the
    /// provider's cache makes cheap; when that would not fit the context
    /// window (`from_transcript`, or the provider says so), it is a shortened
    /// plain-text transcript instead.
    pub(super) async fn compact(
        &self,
        tuning: &Tuning,
        tokens_before: u64,
        mut from_transcript: bool,
        focus: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<(), LlmError> {
        let focus_clean = focus.map(str::trim).filter(|s| !s.is_empty());
        let question = match focus_clean {
            Some(extra) => format!(
                "{SUMMARIZE}\n\nAdditional user instructions — be sure to preserve the following details in your summary:\n{extra}"
            ),
            None => SUMMARIZE.to_string(),
        };
        loop {
            let text = |text: String| json!({ "type": "text", "text": text });
            let (messages, kept_from_turn) = {
                let log = self.log.lock_unpoisoned();
                let all_events = log.events();
                let retained = if from_transcript {
                    None
                } else {
                    choose_retained_turn(all_events, tuning.context_window)
                };
                let slice = match retained {
                    Some((split_idx, _)) => &all_events[..split_idx],
                    None => all_events,
                };
                let kept_turn = retained.map(|(_, t)| t);
                if from_transcript {
                    // Half the window, at about three bytes a token.
                    let budget = usize::try_from((tuning.context_window / 2).saturating_mul(3)).unwrap_or(usize::MAX);
                    (
                        vec![
                            json!({ "role": "user", "content": [text(format!("{}\n\n{question}", transcript(slice, budget)))] }),
                        ],
                        None,
                    )
                } else {
                    let mut messages = derive_messages(slice);
                    // A step starts with the user's turn to speak, so the question joins that message.
                    match messages
                        .last_mut()
                        .filter(|message| message["role"] == "user")
                        .and_then(|message| message["content"].as_array_mut())
                    {
                        Some(content) => content.push(text(question.clone())),
                        None => messages.push(json!({ "role": "user", "content": [text(question.clone())] })),
                    }
                    (messages, kept_turn)
                }
            };
            let request = LlmRequest {
                provider: self.provider(),
                session: self.id.clone(),
                model: self.model(),
                system: self.system(),
                messages,
                // The same tools keep the cached prefix valid; a transcript has no use for them.
                tools: if from_transcript { Vec::new() } else { self.tool_specs() },
                effort: tuning.effort.clone(),
            };
            // The summary is not the agent speaking to the user, so its fragments are not shown.
            let (sender, mut receiver) = unbounded_channel::<StreamDelta>();
            let discard = async { while receiver.recv().await.is_some() {} };
            let (result, ()) = tokio::join!(self.llm.stream(request, sender, cancel.clone()), discard);
            let turn = match result {
                Err(error) if error.context_overflow() && !from_transcript => {
                    from_transcript = true;
                    continue;
                }
                other => other?,
            };
            let written: Vec<&str> = turn
                .content
                .iter()
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .collect();
            let written = written.join("\n");
            let summary = match (written.find("<summary>"), written.rfind("</summary>")) {
                (Some(start), Some(end)) if start < end => &written[start + "<summary>".len()..end],
                _ => written.as_str(),
            }
            .trim();
            if summary.is_empty() {
                return Err(LlmError::Protocol("the model wrote no summary".to_string()));
            }
            let summary = cap_compact_summary(summary, MAX_COMPACT_SUMMARY_CHARS);
            let event = Event::ContextCompacted {
                summary,
                tokens_before,
                focus: focus_clean.map(str::to_string),
                kept_from_turn,
                tokens: providers::tokens(&self.provider(), &turn.usage),
            };
            return self.append(event).map_err(LlmError::Protocol);
        }
    }

    /// Generate a concise title from the first turn's user message and assistant reply when the
    /// session has not been manually renamed yet. Runs with no tools and low effort, and silently
    /// skips subagents, side-chats, CLI providers, or already-named sessions.
    pub(super) async fn auto_title(&self) -> Result<Option<String>, String> {
        if self.read_only || self.parent.is_some() || self.aside.is_some() {
            return Ok(None);
        }
        let provider = self.provider();
        if matches!(
            providers::provider(&provider).map(|known| known.protocol),
            Some(providers::Protocol::Cli(_))
        ) {
            return Ok(None);
        }

        let (user_text, assistant_text, served_model) = {
            let log = self.log.lock_unpoisoned();
            let events = log.events();
            if events
                .iter()
                .any(|env| matches!(env.event, Event::SessionRenamed { .. }))
            {
                return Ok(None);
            }
            let user = events.iter().find_map(|env| match &env.event {
                Event::UserMessage { text, .. } if !text.trim().is_empty() => Some(clip_chars(text.trim(), 600)),
                _ => None,
            });
            let Some(user) = user else {
                return Ok(None);
            };
            let mut last_reply = String::new();
            let mut last_model = String::new();
            for env in events {
                if let Event::AssistantMessage { content, model, .. } = &env.event {
                    if !model.trim().is_empty() {
                        last_model = model.clone();
                    }
                    let joined: String = content
                        .iter()
                        .filter(|b| b["type"] == "text")
                        .filter_map(|b| b["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !joined.trim().is_empty() {
                        last_reply = clip_chars(joined.trim(), 600);
                    }
                }
            }
            (user, last_reply, last_model)
        };

        let configured_model = self.model();
        // Prefer the session's configured model route when explicit (some gateways return a stripped
        // internal `served_model` like `"k3.1-pro"` in responses while only routing `"kimi-k3.1-pro"`
        // on requests); use `served_model` only when the session is configured as `"auto"` or empty.
        let model =
            if (configured_model.is_empty() || configured_model == providers::AUTO_MODEL) && !served_model.is_empty() {
                served_model
            } else {
                configured_model
            };
        let prompt = if assistant_text.is_empty() {
            format!("User message:\n{user_text}")
        } else {
            format!("User message:\n{user_text}\n\nAssistant reply:\n{assistant_text}")
        };
        let request = LlmRequest {
            provider,
            session: self.id.clone(),
            model,
            system: AUTO_TITLE_SYSTEM.to_string(),
            messages: vec![json!({
                "role": "user",
                "content": [{ "type": "text", "text": prompt }],
            })],
            tools: Vec::new(),
            effort: "low".to_string(),
        };

        let cancel = CancellationToken::new();
        let (sender, mut receiver) = unbounded_channel::<StreamDelta>();
        let discard = async { while receiver.recv().await.is_some() {} };
        let timed = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            self.llm.stream(request, sender, cancel.clone()),
        );
        let (result, ()) = tokio::join!(timed, discard);
        let turn = match result {
            Ok(Ok(turn)) => turn,
            Ok(Err(error)) => return Err(error.to_string()),
            Err(_) => {
                cancel.cancel();
                return Ok(None);
            }
        };
        let raw: String = turn
            .content
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let Some(title) = sanitize_auto_title(&raw) else {
            return Ok(None);
        };

        // Re-check so a manual rename performed while the request was in flight always wins.
        {
            let log = self.log.lock_unpoisoned();
            if log
                .events()
                .iter()
                .any(|env| matches!(env.event, Event::SessionRenamed { .. }))
            {
                return Ok(None);
            }
        }
        self.append(Event::SessionRenamed { title: title.clone() })?;
        Ok(Some(title))
    }

    /// Ask the guardian whether a command can run without the user. What it is shown: the user's
    /// messages, what the agent said before the call, the command; never a tool's output. Its verdict
    /// is logged. `Ok(false)` leaves the command to the user, as does a guardian that cannot be
    /// asked; `Err` when the turn was stopped meanwhile.
    pub(super) async fn review(
        &self,
        tool_use_id: &str,
        command: &str,
        said: &[Value],
        guardian: &str,
        cancel: &CancellationToken,
    ) -> Result<bool, ()> {
        let clip = |text: &str, most: usize| -> String {
            let count = text.chars().count();
            if count <= most {
                text.to_string()
            } else {
                format!("…{}", text.chars().skip(count - most).collect::<String>())
            }
        };
        let (asked, delegated_task): (Vec<String>, Option<String>) = if self.parent.is_some() {
            // Lock-ordering invariant: never hold child `self.log` or `self.state` while calling
            // `root_user_messages()`, which briefly locks the root parent's `log`.
            let root_raw = self
                .root_user_messages
                .as_ref()
                .map(|fetch| fetch())
                .unwrap_or_default();
            let root_msgs: Vec<String> = root_raw
                .iter()
                .filter(|text| !text.trim().is_empty())
                .map(|text| clip(text, 2_000))
                .collect();
            if root_msgs.is_empty() {
                return Ok(false);
            }
            let kept = root_msgs[root_msgs.len().saturating_sub(8)..].to_vec();
            let sub_task = {
                let log = self.log.lock_unpoisoned();
                log.events()
                    .iter()
                    .filter_map(|envelope| match &envelope.event {
                        Event::UserMessage { text, .. } if !text.trim().is_empty() => Some(clip(text, 2_000)),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n---\n")
            };
            (kept, (!sub_task.is_empty()).then_some(sub_task))
        } else {
            let log = self.log.lock_unpoisoned();
            let messages: Vec<String> = log
                .events()
                .iter()
                .filter_map(|envelope| {
                    if let Event::UserMessage { text, .. } = &envelope.event {
                        Some(clip(text, 2_000))
                    } else {
                        None
                    }
                })
                .collect();
            (messages[messages.len().saturating_sub(8)..].to_vec(), None)
        };
        let intent: Vec<&str> = said
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect();
        let (_, _, shell) = tools::shell();
        let escaped_asked = asked
            .iter()
            .map(|msg| escape_xml(msg))
            .collect::<Vec<_>>()
            .join("\n---\n");
        let delegated_section = match &delegated_task {
            Some(task) => format!("\n<delegated-task>\n{}\n</delegated-task>", escape_xml(task)),
            None => String::new(),
        };
        let prompt = format!(
            "<workspace>{}</workspace>\n<shell>{}</shell>\n<user-messages>\n{}\n</user-messages>{}\n<agent-said>\n{}\n</agent-said>\n<command>\n{}\n</command>",
            escape_xml(&self.workspace.display().to_string()),
            escape_xml(shell),
            escaped_asked,
            delegated_section,
            escape_xml(&clip(&intent.join("\n"), 2_000)),
            escape_xml(command),
        );
        let request = LlmRequest {
            provider: self.provider(),
            session: self.id.clone(),
            model: guardian.to_string(),
            system: GUARDIAN.to_string(),
            messages: vec![json!({ "role": "user", "content": [{ "type": "text", "text": prompt }] })],
            tools: Vec::new(),
            effort: "low".to_string(),
        };
        let (sender, mut receiver) = unbounded_channel::<StreamDelta>();
        let discard = async { while receiver.recv().await.is_some() {} };
        let (result, ()) = tokio::join!(self.llm.stream(request, sender, cancel.clone()), discard);
        let (allowed, reason, said, failed, tokens) = match result {
            Err(LlmError::Cancelled) => return Err(()),
            Err(error) => (false, error.to_string(), String::new(), true, None),
            Ok(turn) => {
                let written: Vec<&str> = turn
                    .content
                    .iter()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .collect();
                let written = written.join("\n");
                let (allowed, reason) = verdict(&written);
                // The first line as written, so a verdict read wrongly can be seen in the log.
                let said: String = written
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .unwrap_or_default()
                    .chars()
                    .take(200)
                    .collect();
                (
                    allowed,
                    reason,
                    said,
                    false,
                    providers::tokens(&self.provider(), &turn.usage),
                )
            }
        };
        let event = Event::GuardianReviewed {
            tool_use_id: tool_use_id.to_string(),
            model: guardian.to_string(),
            allowed,
            reason,
            verdict: said,
            failed,
            tokens,
        };
        if self.append(event).is_err() {
            return Ok(false);
        }
        Ok(allowed)
    }

    /// Whether the model has said anything since the last compaction: without that there is nothing to summarize.
    pub(super) fn compactable(&self) -> bool {
        let log = self.log.lock_unpoisoned();
        let since = log
            .events()
            .iter()
            .rposition(|envelope| matches!(envelope.event, Event::ContextCompacted { .. }))
            .unwrap_or(0);
        log.events()[since..]
            .iter()
            .any(|envelope| matches!(envelope.event, Event::AssistantMessage { .. }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::Envelope;

    fn env(seq: u64, event: Event) -> Envelope {
        Envelope {
            seq,
            ts: "2026-01-01T00:00:00Z".into(),
            event,
        }
    }

    #[test]
    fn choose_retained_turn_accounts_for_active_turn_volume() {
        let user = |s: &str| Event::UserMessage {
            text: s.into(),
            steering: false,
            mode: Mode::Auto,
            images: vec![],
            files: vec![],
        };
        let asst = |s: &str| Event::AssistantMessage {
            content: vec![json!({ "type": "tool_use", "id": "t1", "name": "read_file", "input": { "path": s } })],
            stop_reason: Some("tool_use".into()),
            model: "m".into(),
            usage: json!({}),
            tokens: None,
        };

        // Window = 4000 -> quarter = 1000, half = 2000.
        // Turn 1 small, Turn 2 ~600 tok, active Turn 3 ~600 tok -> combined 1200 > quarter (1000),
        // but active Turn 3 <= half (2000), so it retains only active Turn 3 instead of overflowing!
        let events = vec![
            env(1, Event::TurnStart { turn: 1 }),
            env(2, user("turn1")),
            env(3, asst("a.rs")),
            env(
                4,
                Event::TurnEnd {
                    turn: 1,
                    reason: "completed".into(),
                    error: None,
                },
            ),
            env(5, Event::TurnStart { turn: 2 }),
            env(6, user(&"x".repeat(1800))),
            env(7, asst("b.rs")),
            env(
                8,
                Event::TurnEnd {
                    turn: 2,
                    reason: "completed".into(),
                    error: None,
                },
            ),
            env(9, Event::TurnStart { turn: 3 }),
            env(10, user("turn3")),
            env(11, asst("c.rs")),
            env(
                12,
                Event::ToolResult {
                    tool_use_id: "t1".into(),
                    tool: "read_file".into(),
                    content: "y".repeat(1800),
                    is_error: false,
                    meta: Value::Null,
                    images: vec![],
                },
            ),
        ];
        assert_eq!(choose_retained_turn(&events, 4000), Some((8, 3)));
        // With a huge window (40_000), Turn 2 + Turn 3 fit within quarter -> retains from Turn 2.
        assert_eq!(choose_retained_turn(&events, 40_000), Some((4, 2)));
        // If active Turn 3 itself exceeds half the window (> 2000), falls back to None (full transcript compaction).
        assert_eq!(choose_retained_turn(&events, 800), None);
    }

    #[test]
    fn xml_escaping_neutralizes_all_metacharacters() {
        assert_eq!(
            escape_xml("a & b <tag attr=\"x\" 'y'>"),
            "a &amp; b &lt;tag attr=&quot;x&quot; &apos;y&apos;&gt;"
        );
    }

    #[test]
    fn sanitize_auto_title_cleans_formatting_and_caps_length() {
        assert_eq!(
            sanitize_auto_title("标题：《拉取三项目代码》。\n附加说明"),
            Some("拉取三项目代码".into())
        );
        assert_eq!(
            sanitize_auto_title("  # Title: \"Fix terminal theme!\"  "),
            Some("Fix terminal theme".into())
        );
        assert_eq!(sanitize_auto_title("   \n  "), None);
        assert_eq!(sanitize_auto_title("「」"), None);
        let long = "a".repeat(50);
        assert_eq!(sanitize_auto_title(&long).map(|s| s.chars().count()), Some(36));
    }

    #[test]
    fn cap_compact_summary_bounds_runaway_growth_while_preserving_head_and_tail() {
        assert_eq!(cap_compact_summary("  short summary  ", 200), "short summary");

        let mut huge = String::from("GOAL: keep user constraints\n");
        for i in 0..500 {
            huge.push_str(&format!("step {i}: verbose intermediate output line\n"));
        }
        huge.push_str("NEXT: run final verification tests");
        assert!(huge.chars().count() > MAX_COMPACT_SUMMARY_CHARS);

        let capped = cap_compact_summary(&huge, 1_000);
        assert!(capped.chars().count() <= 1_000);
        assert!(capped.starts_with("GOAL: keep user constraints"));
        assert!(capped.ends_with("NEXT: run final verification tests"));
        assert!(capped.contains("trimmed to stay within compaction budget"));
        assert!(SUMMARIZE.contains("merge and deduplicate"));
    }
}
