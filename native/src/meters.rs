
use crate::format;
use crate::protocol::{AgentInfo, ClientMessage, ContextCategory, ContextReading, ContextTokenBreakdown, PlanUsage, TabInfo, ThreadItem, UsageWindow};
use crate::shell::Comet;
use rune::{Color, El, LineCap, col, el, icon, row, text, tok};
use rune_kit::{Kit, Placement, Progress, popover};
use std::f32::consts::TAU;
use std::time::{Duration, Instant};

const USAGE_REFRESH: Duration = Duration::from_secs(5 * 60);
const RING: f32 = 15.0;
const RING_STROKE: f32 = RING / 8.0;
const RING_STEPS: f32 = 48.0;
// The meter is grey up to the first, amber at the second and red from the third.
const ROOMY: f32 = 0.6;
const NEARLY_FULL: f32 = 0.8;
const FULL: f32 = 0.95;

#[derive(Default)]
pub struct Meters {
    open: bool,
    context_hovered: Option<String>,
    context_pinned: Option<String>,
    asked_at: Option<Instant>,
}

impl Meters {
    pub fn clear_context(&mut self) {
        self.context_hovered = None;
        self.context_pinned = None;
    }

    pub fn open_context(&mut self, tab: &str) {
        self.context_pinned = Some(tab.to_owned());
    }
}

impl Comet {
    pub fn refresh_outside(&mut self) {
        self.tell(ClientMessage::UsageGet);
        self.meters.asked_at = Some(Instant::now());
        self.images.clear_missing();
        self.terminals.pointed.clear_checks();
        if let Some(tab) = self.workspace.active_tab().cloned() {
            self.tell(ClientMessage::ProjectGet { project: tab.project, part: "space".into() });
            self.pane_stale(&tab.id);
            self.sync_panel();
        }
    }

    pub fn refresh_usage(&mut self) -> Duration {
        match self.meters.asked_at {
            Some(at) if at.elapsed() < USAGE_REFRESH => USAGE_REFRESH - at.elapsed(),
            _ => {
                self.tell(ClientMessage::UsageGet);
                self.meters.asked_at = Some(Instant::now());
                USAGE_REFRESH
            }
        }
    }
}

pub fn usage_button(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let read: Vec<(&AgentInfo, &PlanUsage)> = s.account.agents.iter().filter_map(|a| Some((a, a.usage.as_ref()?))).collect();
    let active = s.workspace.active_tab().and_then(|t| s.account.usage(&t.agent));
    let shown: Vec<&UsageWindow> = active.map_or_else(|| read.iter().flat_map(|(_, u)| &u.windows).collect(), |u| u.windows.iter().collect());
    let fullest = shown.into_iter().max_by(|a, b| a.percent.total_cmp(&b.percent))?;
    let button = row()
        .key("usage-button")
        .h(30.0)
        .gap(7.0)
        .items_center()
        .px(9.0)
        .radius(8.0)
        .hover(k.c.hover)
        .fill(if s.meters.open { k.c.hover } else { rune::Color::TRANSPARENT })
        .role("button")
        .label("Plan usage")
        .expanded(s.meters.open)
        .on_press(|s: &mut Comet| s.meters.open = !s.meters.open)
        .child(icon(&crate::icons::GAUGE, 15.0).color(k.c.text_muted))
        .child(meter(fullest.percent as f32 / 100.0, k))
        .child(text(format!("{}%", fullest.percent.round())).font(crate::theme::figures(12.0)).color(k.c.text_muted));
    if s.meters.open {
        let usage = crate::ui::popover(k, usage_popover(&read, k)).modal(true, |s: &mut Comet| s.meters.open = false);
        layer.push(popover::anchored(k, usage, "usage-button", Placement::BottomEnd, 8.0));
    }
    Some(button)
}

fn meter(value: f32, k: &Kit) -> El {
    Progress::new(Some(value)).height(5.0).color(k.c.text_muted).track_color(k.c.layer_01).build(k).w(26.0).label("Plan usage")
}

fn usage_popover(read: &[(&AgentInfo, &PlanUsage)], k: &Kit) -> El {
    let sections = read.iter().map(|(agent, usage)| {
        let plan = agent.account.as_ref().and_then(|a| a.plan.as_deref()).map(|p| text(format!("{} plan", crate::agents::capitalized(p))).font(crate::theme::text(12.0)).color(k.c.text_faint));
        let heading = row().w_full().gap(7.0).items_center().child(crate::agents::mark(&agent.id, 14.0, k)).child(text(agent.name.clone()).font(crate::theme::medium(12.0)).color(k.c.text_base).grow(1.0)).children(plan);
        col().w_full().gap(10.0).child(heading).children(usage.windows.iter().map(|w| usage_row(w, k)))
    });
    col().w(280.0).padding(12.0).gap(18.0).children(sections)
}

fn usage_row(window: &UsageWindow, k: &Kit) -> El {
    let reset = window.resets_at.as_deref().and_then(format::iso_ms).map(|at| text(reset_label(at, format::now_ms())).font(crate::theme::text(12.0)).color(k.c.text_faint));
    col()
        .w_full()
        .gap(5.0)
        .child(row().w_full().child(text(window.label.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).grow(1.0)).child(text(format!("{}%", window.percent.round())).font(crate::theme::text(13.0)).color(k.c.text_muted)))
        .child(Progress::new(Some(window.percent as f32 / 100.0)).build(k))
        .children(reset)
}

fn reset_label(at_ms: f64, now_ms: f64) -> String {
    let left = at_ms - now_ms;
    if left <= 0.0 {
        return "Resets now".into();
    }
    if left < format::DAY_MS {
        let minutes = (left / 60_000.0).round() as u64;
        return if minutes < 60 { format!("Resets in {minutes} min") } else { format!("Resets in {} h {} min", minutes / 60, minutes % 60) };
    }
    format!("Resets {}", format::weekday_time(at_ms))
}

pub fn context_ring(s: &Comet, tab: &TabInfo, reading: &ContextReading, k: &Kit, layer: &mut Vec<El>) -> El {
    let hovered = s.meters.context_hovered.as_deref() == Some(tab.id.as_str());
    let pinned = s.meters.context_pinned.as_deref() == Some(tab.id.as_str());
    let show = hovered || pinned;
    let filled = (reading.percent as f32 / 100.0).clamp(0.0, 1.0);
    let hover_tab = tab.id.clone();
    let press_tab = tab.id.clone();
    let trigger = row()
        .key("context-ring")
        .h(28.0)
        .gap(6.0)
        .items_center()
        .px(6.0)
        .radius(k.radius.md)
        .hover(k.c.hover)
        .fill(if pinned { k.c.hover } else { Color::TRANSPARENT })
        .role("button")
        .label("Context window")
        .expanded(show)
        .on_hover_change(move |s: &mut Comet, over, _| {
            if over {
                s.meters.context_hovered = Some(hover_tab.clone());
            } else if s.meters.context_hovered.as_deref() == Some(hover_tab.as_str()) {
                s.meters.context_hovered = None;
            }
        })
        .on_press(move |s: &mut Comet| {
            if s.meters.context_pinned.as_deref() == Some(press_tab.as_str()) {
                s.meters.clear_context();
            } else {
                s.meters.context_pinned = Some(press_tab.clone());
            }
        })
        .child(ring(filled, k).label("Context"))
        .child(text(format!("{}%", reading.percent.round())).font(crate::theme::figures(13.0)).color(fullness(filled, k)));
    if show {
        let card = crate::ui::popover(k, context_popover(s, tab, reading, k));
        let card = if pinned { card.modal(true, |s: &mut Comet| s.meters.clear_context()) } else { card };
        layer.push(popover::anchored(k, card, "context-ring", Placement::BottomEnd, 8.0));
    }
    trigger
}

fn fullness(filled: f32, k: &Kit) -> Color {
    let part = |from: f32, to: f32| ((filled - from) / (to - from)).clamp(0.0, 1.0);
    if filled < NEARLY_FULL { k.c.text_muted.mix(k.c.warning.fg, part(ROOMY, NEARLY_FULL)) } else { k.c.warning.fg.mix(k.c.danger.fg, part(NEARLY_FULL, FULL)) }
}

// rune-kit's ProgressCircle jumps to a new value. This one moves to it, in a commit the core causes too.
fn ring(filled: f32, k: &Kit) -> El {
    let goal = (filled, fullness(filled, k));
    let track = k.c.layer_04;
    el().size(RING, RING).role("progressbar").range_value(f64::from(filled), 0.0, 1.0).a11y_value(format!("{}%", (filled * 100.0).round())).shape_between_morph(
        [],
        goal,
        tok::motion::GLIDE,
        |a, b, t| (a.0 + (b.0 - a.0) * t, a.1.mix(b.1, t)),
        move |_, pose, shape| {
            let (filled, ink) = pose.copied().unwrap_or(goal);
            let shape = shape.stroke_with(arc(1.0), true, RING_STROKE, LineCap::Round, track);
            if filled <= 0.0 { shape } else { shape.stroke_with(arc(filled.min(1.0)), filled >= 1.0, RING_STROKE, LineCap::Round, ink) }
        },
    )
}

fn arc(part: f32) -> Vec<[f32; 2]> {
    let radius = RING * 7.0 / 16.0 - RING_STROKE / 2.0;
    let steps = (RING_STEPS * part).ceil().max(1.0) as usize;
    (0..=steps)
        .map(|step| {
            let (sin, cos) = (TAU * (part * step as f32 / steps as f32 - 0.25)).sin_cos();
            [RING / 2.0 + radius * cos, RING / 2.0 + radius * sin]
        })
        .collect()
}

fn context_popover(s: &Comet, tab: &TabInfo, reading: &ContextReading, k: &Kit) -> El {
    let free = (reading.max_tokens - reading.tokens).max(0.0);
    let visible_categories: Vec<&ContextCategory> = reading.categories.iter().filter(|c| (c.kind == "used" || c.kind == "buffer") && c.tokens > 0.0).collect();

    let bar = if !visible_categories.is_empty() && reading.max_tokens > 0.0 {
        segmented_bar(&visible_categories, reading.max_tokens, k)
    } else {
        Progress::new(Some((reading.percent / 100.0).clamp(0.0, 1.0) as f32)).build(k)
    };

    let auto_compact = reading
        .auto_compact_threshold
        .filter(|&threshold| threshold > 0.0 && reading.max_tokens > 0.0 && reading.auto_compact_enabled != Some(false))
        .map(|threshold| {
            let pct = ((threshold / reading.max_tokens) * 100.0).round();
            text(format!("Auto-compacts at {} ({pct}%)", format::tokens(threshold))).font(crate::theme::text(11.0)).color(k.c.text_faint)
        });

    let header = col()
        .w_full()
        .gap(6.0)
        .child(row().w_full().items_center().child(text("Context window").font(crate::theme::medium(12.0)).color(k.c.text_base).grow(1.0)).child(text(format!("{}%", reading.percent.round())).font(crate::theme::medium(12.0)).color(k.c.text_muted)))
        .children(reading.model.clone().map(|name| text(name).font(crate::theme::text(11.0)).color(k.c.text_faint).truncate()))
        .child(row().w_full().items_center().child(text(format!("{} / {}", format::grouped(reading.tokens), format::grouped(reading.max_tokens))).font(crate::theme::text(12.0)).color(k.c.text_muted).grow(1.0)).child(text(format!("{} free", format::tokens(free))).font(crate::theme::text(12.0)).color(k.c.text_faint)))
        .child(bar)
        .children(auto_compact);

    let mut body = col().key("context-popover").w(280.0).padding(12.0).gap(10.0).child(header);

    if !visible_categories.is_empty() {
        let rows = visible_categories.iter().map(|cat| {
            row()
                .w_full()
                .gap(7.0)
                .items_center()
                .child(el().size(6.0, 6.0).radius(3.0).fill(category_color(cat, k)))
                .child(text(cat.name.clone()).font(crate::theme::text(12.0)).color(k.c.text_muted).truncate().grow(1.0))
                .child(text(format::tokens(cat.tokens)).font(crate::theme::text(12.0)).color(k.c.text_base))
        });
        body = body.child(divider(k)).child(col().w_full().gap(5.0).children(rows));
    }

    if let Some(last) = &reading.last {
        body = body.child(divider(k)).child(last_turn_section(last, k));
    }

    let compactions = s
        .threads
        .get(&tab.id)
        .map_or(0, |t| t.items.iter().filter(|item| matches!(item, ThreadItem::Compaction { status, .. } if status == "done")).count());
    let total_rows = session_totals_section(reading.total.as_ref(), compactions, k);
    if !total_rows.is_empty() {
        body = body.child(divider(k)).child(col().w_full().gap(5.0).children(total_rows));
    }

    body
}

fn last_turn_section(last: &ContextTokenBreakdown, k: &Kit) -> El {
    let cached_badge = last
        .cached_input_tokens
        .and_then(|cached| cache_hit_percent(last.input_tokens, cached))
        .map(|pct| text(format!("{pct}% cached")).font(crate::theme::text(11.0)).color(k.c.success.fg));
    let mut rows = vec![kv_row("Input", format::grouped(last.input_tokens), k)];
    if let Some(cached) = last.cached_input_tokens.filter(|&n| n > 0.0) {
        rows.push(kv_row("Cached", format::grouped(cached), k));
    }
    if let Some(write) = last.cache_write_tokens.filter(|&n| n > 0.0) {
        rows.push(kv_row("Cache write", format::grouped(write), k));
    }
    rows.push(kv_row("Output", format::grouped(last.output_tokens), k));
    if let Some(reasoning) = last.reasoning_tokens.filter(|&n| n > 0.0) {
        rows.push(kv_row("Reasoning", format::grouped(reasoning), k));
    }
    col()
        .w_full()
        .gap(5.0)
        .child(row().w_full().items_center().child(text("Last turn").font(crate::theme::text(11.0)).color(k.c.text_faint).grow(1.0)).children(cached_badge))
        .children(rows)
}

fn session_totals_section(total: Option<&ContextTokenBreakdown>, compactions: usize, k: &Kit) -> Vec<El> {
    let mut rows = Vec::new();
    if let Some(total) = total {
        let sum = total.input_tokens + total.output_tokens;
        if sum > 0.0 {
            let value = match total.cached_input_tokens.and_then(|c| cache_hit_percent(total.input_tokens, c)) {
                Some(pct) => format!("{} · {pct}% cached", format::tokens(sum)),
                None => format::tokens(sum),
            };
            rows.push(kv_row("Session total", value, k));
        }
        if let Some(cost) = total.cost_usd.filter(|&c| c > 0.0) {
            rows.push(kv_row("Est. cost", format_cost(cost), k));
        }
    }
    if compactions > 0 {
        rows.push(kv_row("Compacted", format::plural(compactions, "time"), k));
    }
    rows
}

fn segmented_bar(categories: &[&ContextCategory], max_tokens: f64, k: &Kit) -> El {
    let mut used = 0.0_f64;
    let mut segments = Vec::new();
    for cat in categories {
        let share = (cat.tokens / max_tokens).clamp(0.0, (1.0 - used).max(0.0));
        if share <= 0.0 {
            continue;
        }
        used += share;
        segments.push(el().h_full().w_frac(share as f32).fill(category_color(cat, k)));
    }
    row().w_full().h(6.0).radius(999.0).fill(k.c.layer_01).clip_rounded(3.0).children(segments)
}

fn category_color(cat: &ContextCategory, k: &Kit) -> Color {
    match cat.id.as_deref() {
        Some("messages") => k.c.text_accent,
        Some("system_prompt" | "system_tools") => k.c.text_muted,
        Some("mcp_tools" | "mcp_instructions") => k.c.success.fg,
        Some("memory_files" | "skills" | "custom_agents") => k.c.warning.fg,
        Some("autocompact_buffer" | "compact_buffer") => k.c.text_faint.alpha(0.45),
        _ if cat.kind == "buffer" => k.c.text_faint.alpha(0.45),
        _ => k.c.text_muted,
    }
}

fn kv_row(label: &str, value: String, k: &Kit) -> El {
    row().w_full().items_center().child(text(label.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_muted).grow(1.0)).child(text(value).font(crate::theme::text(12.0)).color(k.c.text_base))
}

fn divider(k: &Kit) -> El {
    el().w_full().h(1.0).fill(k.c.border_base)
}

fn cache_hit_percent(input_tokens: f64, cached_tokens: f64) -> Option<f64> {
    (input_tokens > 0.0 && cached_tokens > 0.0).then(|| ((cached_tokens / input_tokens) * 100.0).clamp(0.0, 100.0).round())
}

fn format_cost(usd: f64) -> String {
    if usd < 0.01 { format!("${usd:.3}") } else { format!("${usd:.2}") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::{CoreState, view};
    use rune::{Env, Runtime};

    fn hear(rt: &mut Runtime<Comet>, message: serde_json::Value) {
        let message: CoreMessage = serde_json::from_value(message).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
    }

    fn runtime_with_context(reading: serde_json::Value) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        let mut rt = Runtime::new(s, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        hear(&mut rt, serde_json::json!({
            "type": "agents",
            "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp", "slash-commands"], "models": [] }]
        }));
        hear(&mut rt, serde_json::json!({
            "type": "tabs",
            "active": "a",
            "tabs": [
                { "id": "a", "title": "Fix login", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" },
                { "id": "b", "title": "Second", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }
            ]
        }));
        hear(&mut rt, serde_json::json!({
            "type": "session.history",
            "tabId": "a",
            "items": [
                { "type": "user", "id": "u1", "text": "Fix it" },
                { "type": "compaction", "id": "c1", "status": "done", "preTokens": 150_000.0, "postTokens": 30_000.0 }
            ]
        }));
        hear(&mut rt, serde_json::json!({
            "type": "session.event",
            "tabId": "a",
            "event": { "kind": "subagent", "subagent": { "id": "sub1", "description": "Check tests", "status": "running", "startedAt": 1.0, "toolUses": 0, "items": [] } }
        }));
        hear(&mut rt, serde_json::json!({
            "type": "session.event",
            "tabId": "a",
            "event": { "kind": "context", "reading": reading }
        }));
        rt.frame(1.0);
        rt
    }

    fn texts(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn a_reset_reads_in_minutes_then_hours_within_a_day() {
        assert_eq!(reset_label(0.0, 1.0), "Resets now");
        assert_eq!(reset_label(45.0 * 60_000.0, 0.0), "Resets in 45 min");
        assert_eq!(reset_label(134.0 * 60_000.0, 0.0), "Resets in 2 h 14 min");
        assert!(reset_label(3.0 * format::DAY_MS, 0.0).starts_with("Resets "));
    }

    #[test]
    fn formats_small_and_regular_usd_costs() {
        assert_eq!(format_cost(0.004), "$0.004");
        assert_eq!(format_cost(0.42), "$0.42");
    }

    #[test]
    fn header_places_context_meter_left_of_lineage_and_extensions() {
        let rt = runtime_with_context(serde_json::json!({ "percent": 38.0, "tokens": 76_000.0, "maxTokens": 200_000.0 }));
        let context_x = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("context-ring")).unwrap().rect[0];
        let lineage_x = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("lineage")).unwrap().rect[0];
        let ext_x = rt.elements().into_iter().find(|e| e.label.as_deref() == Some("MCP servers and skills")).unwrap().rect[0];
        assert!(context_x < lineage_x && lineage_x < ext_x, "expected context ({context_x}) < lineage ({lineage_x}) < extensions ({ext_x})");
    }

    #[test]
    fn hovering_and_pinning_context_meter_shows_breakdown_and_dismisses_cleanly() {
        let mut rt = runtime_with_context(serde_json::json!({
            "percent": 38.0,
            "tokens": 76_000.0,
            "maxTokens": 200_000.0,
            "model": "claude-opus-4-6",
            "categories": [
                { "id": "system_prompt", "name": "System prompt", "tokens": 8_000.0, "kind": "used" },
                { "id": "messages", "name": "Messages", "tokens": 68_000.0, "kind": "used" },
                { "id": "autocompact_buffer", "name": "Autocompact buffer", "tokens": 33_000.0, "kind": "buffer" }
            ],
            "autoCompactThreshold": 167_000.0,
            "autoCompactEnabled": true,
            "last": { "inputTokens": 40_000.0, "cachedInputTokens": 30_000.0, "cacheWriteTokens": 2_000.0, "outputTokens": 1_200.0 },
            "total": { "inputTokens": 120_000.0, "cachedInputTokens": 90_000.0, "outputTokens": 5_000.0, "costUsd": 0.42 }
        }));
        assert!(rt.find("context-popover").is_none());

        let (x, y) = rt.find("context-ring").unwrap();
        rt.pointer_move(x, y);
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_some());
        let shown = texts(&rt);
        for expected in ["Context window", "claude-opus-4-6", "76,000 / 200,000", "124k free", "Auto-compacts at 167k (84%)", "System prompt", "Messages", "Last turn", "75% cached", "Cache write", "Session total", "125k · 75% cached", "Est. cost", "$0.42", "Compacted", "1 time"] {
            assert!(shown.iter().any(|t| t == expected), "missing {expected:?} in {shown:?}");
        }

        rt.pointer_move(10.0, 10.0);
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_none());

        let (x, y) = rt.find("context-ring").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.find("context-popover").is_some());

        rt.pointer_move(10.0, 10.0);
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_some(), "pinned popover remains open after pointer leaves");

        rt.update(|s, _| s.edit(|w| w.show_tab("b")));
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_none(), "switching tabs hides previous tab's popover");

        rt.update(|s, _| s.edit(|w| w.show_tab("a")));
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_some());
        rt.pointer_down(10.0, 10.0);
        rt.pointer_up(10.0, 10.0);
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_none(), "clicking outside dismisses pinned popover");
    }

    #[test]
    fn the_popover_names_the_model_that_runs_and_never_the_one_picked() {
        for (running, shown) in [(serde_json::json!("GPT-6-Luna"), Some("GPT-6-Luna")), (serde_json::Value::Null, None)] {
            let mut rt = runtime_with_context(serde_json::json!({ "percent": 25.0, "tokens": 50_000.0, "maxTokens": 200_000.0, "model": running }));
            hear(&mut rt, serde_json::json!({
                "type": "agent.patch",
                "id": "claude",
                "models": [{ "value": "gpt-6-sol", "label": "GPT-6-Sol", "description": "", "efforts": [], "fast": false, "permissionModes": ["auto"] }]
            }));
            rt.update(|s, _| s.edit(|w| w.change_tab("a", |t| t.model = "gpt-6-sol".into())));
            let (x, y) = rt.find("context-ring").unwrap();
            rt.pointer_move(x, y);
            rt.frame(1.0);
            let popover = rt.elements().into_iter().filter(|e| e.path.contains("context-popover")).filter_map(|e| e.text).collect::<Vec<_>>();
            assert!(popover.iter().any(|t| t == "Context window"), "{popover:?}");
            assert_eq!(popover.iter().find(|t| t.starts_with("GPT")).map(String::as_str), shown);
        }
    }

    #[test]
    fn minimal_reading_renders_popover_without_breakdown_sections() {
        let mut rt = runtime_with_context(serde_json::json!({ "percent": 25.0, "tokens": 50_000.0, "maxTokens": 200_000.0 }));
        let (x, y) = rt.find("context-ring").unwrap();
        rt.pointer_move(x, y);
        rt.frame(1.0);
        assert!(rt.find("context-popover").is_some());
        let shown = texts(&rt);
        assert!(shown.iter().any(|t| t == "50,000 / 200,000"));
        assert!(shown.iter().any(|t| t == "150k free"));
        assert!(!shown.iter().any(|t| t == "Last turn"));
        assert!(!shown.iter().any(|t| t == "Session total"));
    }

    #[test]
    fn the_context_ring_turns_amber_as_it_fills_and_red_when_it_is_nearly_full() {
        let k = crate::theme::kit(true);
        for (filled, ink) in [(0.0, k.c.text_muted), (0.6, k.c.text_muted), (0.8, k.c.warning.fg), (0.95, k.c.danger.fg), (1.0, k.c.danger.fg)] {
            let is = fullness(filled, k);
            assert!((is.r - ink.r).abs() + (is.g - ink.g).abs() + (is.b - ink.b).abs() < 0.001, "{filled}: {is:?}");
        }
        assert!(![k.c.text_muted, k.c.warning.fg].contains(&fullness(0.7, k)), "between two it is on the way");
    }
}
