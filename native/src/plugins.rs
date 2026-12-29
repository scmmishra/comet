
use crate::diff_view::{self, DiffMode, DiffRowKind, DiffView, PlacedDiff, parse};
use crate::format;
use crate::protocol::{ClientMessage, DrawnView, TabLayout, UiOp};
use crate::shell::Comet;
use crate::theme;
use crate::icons;
use rune::{El, ScrollSpec, TextEdit, col, el, icon, memo, row, text, text_input};
use rune_theme_opencode::icons as ic;
use rune_kit::{Badge, ButtonVariant, Kit};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::OnceLock;

const ROOT_NODE: &str = "root";
const TEXT_NODE: &str = "#text";
const DIFF_NODE: &str = "diff";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Node {
    pub kind: String,
    pub props: Map<String, Value>,
    pub children: Vec<u64>,
    pub text: Option<String>,
    parent: Option<u64>,
}

pub fn apply_ops(nodes: &mut HashMap<u64, Node>, ops: &[UiOp]) {
    fn detach(nodes: &mut HashMap<u64, Node>, id: u64) {
        let parent = nodes.get_mut(&id).and_then(|n| n.parent.take());
        if let Some(parent) = parent.and_then(|p| nodes.get_mut(&p)) {
            parent.children.retain(|c| *c != id);
        }
    }
    fn drop_tree(nodes: &mut HashMap<u64, Node>, id: u64) {
        if let Some(node) = nodes.remove(&id) {
            for child in node.children {
                drop_tree(nodes, child);
            }
        }
    }
    let mut removed = Vec::new();
    for op in ops {
        match op {
            UiOp::Create { id, kind } => {
                nodes.insert(*id, Node { kind: kind.clone(), ..Node::default() });
            }
            UiOp::Text { id, text } => match nodes.get_mut(id) {
                Some(node) => node.text = Some(text.clone()),
                None => {
                    nodes.insert(*id, Node { kind: TEXT_NODE.into(), text: Some(text.clone()), ..Node::default() });
                }
            },
            UiOp::Set { id, key, value } => {
                if let Some(node) = nodes.get_mut(id) {
                    node.props.insert(key.clone(), value.clone());
                }
            }
            UiOp::Insert { parent, id, before } => {
                if !nodes.contains_key(parent) || !nodes.contains_key(id) {
                    continue;
                }
                detach(nodes, *id);
                let siblings = &mut nodes.get_mut(parent).expect("checked above").children;
                match before.and_then(|b| siblings.iter().position(|c| *c == b)) {
                    Some(at) => siblings.insert(at, *id),
                    None => siblings.push(*id),
                }
                nodes.get_mut(id).expect("checked above").parent = Some(*parent);
            }
            UiOp::Remove { id, .. } => {
                detach(nodes, *id);
                removed.push(*id);
            }
        }
    }
    for id in removed {
        if nodes.get(&id).is_some_and(|n| n.parent.is_none()) {
            drop_tree(nodes, id);
        }
    }
}

#[derive(Default)]
pub struct Plugins {
    nodes: HashMap<String, HashMap<u64, Node>>,
    pub layouts: HashMap<String, TabLayout>,
    asked: HashSet<String>,
    inputs: HashMap<(String, u64), Field>,
    pub setups: Vec<crate::protocol::ProjectSetup>,
    diffs: HashMap<(String, u64), PluginDiff>,
    pictures: std::cell::RefCell<HashMap<(String, u64), crate::images::Kept>>,
}

const ECHOES_KEPT: usize = 64;

struct Field {
    edit: TextEdit,
    heard: String,
    sent: VecDeque<String>,
}

impl Field {
    fn new(value: &str) -> Field {
        Field { edit: TextEdit::new(value), heard: value.to_owned(), sent: VecDeque::new() }
    }

    fn typed(&mut self) -> Option<String> {
        if self.edit.text == self.heard {
            return None;
        }
        self.heard = self.edit.text.clone();
        if self.sent.len() == ECHOES_KEPT {
            self.sent.pop_front();
        }
        self.sent.push_back(self.heard.clone());
        Some(self.heard.clone())
    }

    fn set(&mut self, value: &str) {
        if let Some(at) = self.sent.iter().position(|text| text == value) {
            self.sent.drain(..=at);
            return;
        }
        self.sent.clear();
        self.heard = value.to_owned();
        if self.edit.text != value {
            self.edit.replace_text(value);
        }
    }
}

struct PluginDiff {
    source: Value,
    sections: Vec<SectionHeading>,
    placed: PlacedDiff,
}

struct SectionHeading {
    /// The index of the section's first file.
    file: usize,
    label: Option<String>,
    title: String,
    note: Option<String>,
}

fn diff_source_matches(source: &Value, props: &Map<String, Value>) -> bool {
    let Some(pair) = source.as_array() else { return false };
    let eq = |slot: Option<&Value>, prop: Option<&Value>| match (slot, prop) {
        (None | Some(Value::Null), None) => true,
        (Some(a), Some(b)) => a == b,
        _ => false,
    };
    eq(pair.first(), props.get("patch")) && eq(pair.get(1), props.get("sections"))
}

impl Plugins {
    pub fn forget_asked(&mut self) {
        self.asked.clear();
    }

    pub fn apply(&mut self, plugin: &str, ops: &[UiOp], reset: bool) {
        let nodes = self.nodes.entry(plugin.to_owned()).or_default();
        if reset {
            nodes.clear();
        }
        apply_ops(nodes, ops);
        for op in ops {
            if let UiOp::Set { id, key, value } = op
                && key == "value"
                && let Some(field) = self.inputs.get_mut(&(plugin.to_owned(), *id))
            {
                field.set(value.as_str().unwrap_or(""));
            }
        }
        self.inputs.retain(|(owner, id), _| owner != plugin || nodes.contains_key(id));
    }

    pub fn forget_tab(&mut self, tab: &str) {
        self.asked.remove(tab);
        self.layouts.remove(tab);
    }

    pub fn set_diff_mode(&mut self, mode: DiffMode) {
        for diff in self.diffs.values_mut() {
            diff_view::set_mode(&mut diff.placed.state, mode);
        }
    }

    fn node(&self, plugin: &str, id: u64) -> Option<&Node> {
        self.nodes.get(plugin)?.get(&id)
    }

    pub fn is_empty(&self, view: &DrawnView) -> bool {
        self.node(&view.plugin, view.root).is_none_or(|n| n.children.is_empty())
    }
}

fn handler(props: &Map<String, Value>, name: &str) -> Option<u64> {
    props.get(name)?.get("handler")?.as_u64()
}

fn prop<'a>(props: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    props.get(name)?.as_str()
}

impl Comet {
    pub fn take_plugin_ops(&mut self, plugin: &str, ops: &[UiOp], reset: bool) {
        self.plugins.apply(plugin, ops, reset);
        let nodes = self.plugins.nodes.get(plugin);
        let is_diff = |id: u64| nodes.and_then(|n| n.get(&id)).is_some_and(|n| n.kind == DIFF_NODE);
        self.plugins.diffs.retain(|(owner, id), _| owner != plugin || is_diff(*id));
        self.plugins.pictures.borrow_mut().retain(|(owner, id), _| owner != plugin || nodes.is_some_and(|n| n.get(id).is_some_and(|n| n.kind == "markdown")));
        let changed: Vec<(u64, Map<String, Value>)> = nodes
            .into_iter()
            .flatten()
            .filter(|(_, n)| n.kind == DIFF_NODE)
            .filter(|(id, n)| self.plugins.diffs.get(&(plugin.to_owned(), **id)).is_none_or(|had| !diff_source_matches(&had.source, &n.props)))
            .map(|(id, n)| (*id, n.props.clone()))
            .collect();
        for (id, props) in changed {
            let diff = self.plugin_diff(&props);
            self.plugins.diffs.insert((plugin.to_owned(), id), diff);
        }
    }

    fn plugin_diff(&self, props: &Map<String, Value>) -> PluginDiff {
        let source = serde_json::json!([props.get("patch"), props.get("sections")]);
        let Some(sections) = props.get("sections").and_then(Value::as_array) else {
            return PluginDiff { source, sections: Vec::new(), placed: PlacedDiff::new(self.panel.diff_state(parse(prop(props, "patch").unwrap_or("")))) };
        };
        let (mut files, mut headings) = (Vec::new(), Vec::new());
        for section in sections {
            let text = |name: &str| section.get(name).and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_owned);
            headings.push(SectionHeading { file: files.len(), label: text("label"), title: text("title").unwrap_or_default(), note: text("note") });
            files.extend(parse(section.get("patch").and_then(Value::as_str).unwrap_or("")));
        }
        PluginDiff { source, sections: headings, placed: PlacedDiff::new(diff_view::state(files, self.panel.diff_mode(), false)) }
    }

    pub fn load_layout(&mut self) {
        let Some(tab) = self.workspace.active.clone() else { return };
        if self.plugins.asked.insert(tab.clone()) {
            self.tell(ClientMessage::LayoutGet { tab_id: tab });
        }
    }

    pub fn open_setup(&mut self, project: &str, setup: &str, title: &str) {
        let tab = self.new_tab(project.to_owned());
        let id = tab.id.clone();
        self.plugins.asked.insert(id.clone());
        self.edit(|w| {
            w.insert(crate::workspace::Place::End, tab);
            w.name_tab(&id, title);
        });
        self.tell(ClientMessage::SetupOpen { tab_id: id, setup: setup.to_owned() });
    }

    fn fire(&self, plugin: &str, handler: Option<u64>, args: Vec<Value>) {
        if let Some(handler) = handler {
            self.tell(ClientMessage::PluginEvent { plugin: plugin.to_owned(), handler, args });
        }
    }

    pub fn panel_shown(&mut self, tab: &str, id: &str) {
        let untouched = self.workspace.tab(tab).is_some_and(|t| t.panel_open.is_none());
        let id = id.to_owned();
        self.edit_for_plugin(tab, |w| {
            w.change_tab(tab, |t| {
                t.front_pane_tab(&id);
                if untouched {
                    t.panel_open = Some(true);
                }
            });
        });
    }

    pub fn sync_plugin_inputs(&mut self) {
        let mut events = Vec::new();
        for ((plugin, id), field) in &mut self.plugins.inputs {
            let Some(node) = self.plugins.nodes.get(plugin).and_then(|n| n.get(id)) else { continue };
            if let Some(text) = field.typed() {
                events.push((plugin.clone(), handler(&node.props, "onInput"), vec![Value::String(text)]));
            }
        }
        if !events.is_empty() {
            self.typed_in_pane();
        }
        for (plugin, handler, args) in events {
            self.fire(&plugin, handler, args);
        }
    }
}

const PANEL_INSET: f32 = 12.0;
/// The most characters a text may have and still sit beside others in a row.
const ROW_TEXT_LIMIT: usize = 48;

#[derive(Clone, Copy, PartialEq)]
pub enum Frame {
    Card,
    Pane,
    Panel,
}

pub fn view(s: &Comet, view: &DrawnView, project: &str, frame: Frame, k: &Kit) -> El {
    node_view(s, &view.plugin, view.root, project, frame, k)
}

fn children(s: &Comet, plugin: &str, node: &Node, project: &str, frame: Frame, k: &Kit) -> Vec<El> {
    node.children.iter().map(|c| node_view(s, plugin, *c, project, frame, k).key(format!("node-{c}"))).collect()
}

fn is_row(node: &Node) -> bool {
    prop(&node.props, "direction") == Some("row")
}

fn grows(node: &Node) -> bool {
    node.props.get("grow").and_then(Value::as_bool) == Some(true)
}

fn has_diff_child(s: &Comet, plugin: &str, node: &Node) -> bool {
    node.children.iter().filter_map(|c| s.plugins.node(plugin, *c)).any(|c| c.kind == DIFF_NODE)
}

/// The column that is a panel's only child and holds a diff.
fn diff_column<'a>(s: &'a Comet, plugin: &str, root: &Node) -> Option<&'a Node> {
    let [only] = root.children[..] else { return None };
    s.plugins.node(plugin, only).filter(|c| c.kind == "stack" && !is_row(c) && has_diff_child(s, plugin, c))
}

fn panel_contains_diff(s: &Comet, plugin: &str, id: u64) -> bool {
    s.plugins.node(plugin, id).is_some_and(|root| has_diff_child(s, plugin, root) || diff_column(s, plugin, root).is_some())
}

fn should_collapse_row(s: &Comet, plugin: &str, node: &Node) -> bool {
    node.children.len() > 1
        && node.children.iter().filter_map(|c| s.plugins.node(plugin, *c)).any(|c| match c.kind.as_str() {
            "stack" => !is_row(c) && c.children.len() > 1,
            "markdown" | DIFF_NODE | "list" | "messages" => true,
            "text" => {
                let length: usize = c.children.iter().filter_map(|t| s.plugins.node(plugin, *t)?.text.as_ref()).map(|t| t.chars().count()).sum();
                length > ROW_TEXT_LIMIT
            }
            _ => false,
        })
}

fn panel_root(s: &Comet, plugin: &str, id: u64, node: &Node, project: &str, k: &Kit) -> El {
    let root = col().w_full().grow(1.0).min_h(0.0);
    if !panel_contains_diff(s, plugin, id) {
        return root.px(PANEL_INSET).pb(PANEL_INSET).children(children(s, plugin, node, project, Frame::Panel, k));
    }
    match (diff_column(s, plugin, node), &node.children[..]) {
        (Some(column), [only]) => root.child(stack_view(s, plugin, column, full_bleed_children(s, plugin, column, project, k)).w_full().key(format!("node-{only}"))),
        _ => root.children(full_bleed_children(s, plugin, node, project, k)),
    }
}

/// Diffs reach the panel's edges. Everything beside them keeps the panel's inset.
fn full_bleed_children(s: &Comet, plugin: &str, node: &Node, project: &str, k: &Kit) -> Vec<El> {
    let place = |c: &u64| {
        let drawn = node_view(s, plugin, *c, project, Frame::Panel, k);
        let child = s.plugins.node(plugin, *c);
        let placed = if child.is_some_and(|c| c.kind == DIFF_NODE) {
            drawn
        } else {
            let inset = col().w_full().px(PANEL_INSET).child(drawn);
            // A child that fills the height left scrolls only if its wrapper fills it too.
            let fills = child.is_some_and(|c| matches!(c.kind.as_str(), "list" | "markdown" | "messages") || (c.kind == "stack" && grows(c)));
            if fills { inset.grow(1.0).min_h(0.0) } else { inset }
        };
        placed.key(format!("node-{c}"))
    };
    node.children.iter().map(place).collect()
}

fn stack_view(s: &Comet, plugin: &str, node: &Node, children: Vec<El>) -> El {
    let gap = node.props.get("gap").and_then(Value::as_f64).unwrap_or(2.0) as f32 * 4.0;
    let base = match is_row(node) {
        true if should_collapse_row(s, plugin, node) => col().items_start(),
        true => row().items_center(),
        false => col(),
    };
    let base = base.min_w(0.0).min_h(0.0).gap(gap).children(children);
    if grows(node) { base.grow(1.0) } else { base }
}

fn node_view(s: &Comet, plugin: &str, id: u64, project: &str, frame: Frame, k: &Kit) -> El {
    let Some(node) = s.plugins.node(plugin, id) else { return el() };
    let props = &node.props;
    let plugin_owned = plugin.to_owned();
    match node.kind.as_str() {
        TEXT_NODE => text(node.text.clone().unwrap_or_default()).font(crate::theme::text(13.0)).color(k.c.text_base).wrap(),
        ROOT_NODE if frame == Frame::Panel => panel_root(s, plugin, id, node, project, k),
        ROOT_NODE => col().w_full().grow(1.0).min_h(0.0).children(children(s, plugin, node, project, frame, k)),
        "stack" => stack_view(s, plugin, node, children(s, plugin, node, project, frame, k)),
        "text" => {
            let (font, color) = match prop(props, "tone") {
                Some("muted") => (crate::theme::text(13.0), k.c.text_faint),
                Some("strong") => (crate::theme::medium(13.0), k.c.text_base),
                _ => (crate::theme::text(13.0), k.c.text_base),
            };
            let words: String = node.children.iter().filter_map(|c| s.plugins.node(plugin, *c)?.text.clone()).collect();
            text(words).font(font).color(color).wrap()
        }
        "list" => col().w_full().grow(1.0).min_h(0.0).gap(1.0).scroll(ScrollSpec { stick_bottom: false }).children(children(s, plugin, node, project, frame, k)),
        "item" => item_view(s, props, plugin_owned, project, frame, k),
        "button" => {
            let variant = match prop(props, "variant") {
                Some("primary") => ButtonVariant::Contrast,
                Some("ghost") => ButtonVariant::Ghost,
                _ => ButtonVariant::Neutral,
            };
            let on_click = handler(props, "onClick");
            let button = crate::theme::button(prop(props, "label").unwrap_or(""))
                .variant(variant)
                .disabled(props.get("disabled").and_then(Value::as_bool) == Some(true))
                .on_press(move |s: &mut Comet| s.fire(&plugin_owned, on_click, Vec::new()))
                .build(k);
            crate::keyboard::returning(button)
        }
        "textinput" => input_view(s, plugin, id, props, k),
        DIFF_NODE => diff_view(s, plugin, id, k),
        "messages" => messages_view(s, plugin, id, props, k),
        "markdown" => {
            let kept = s.plugins.pictures.borrow_mut().entry((plugin.to_owned(), id)).or_default().clone();
            let text_str = prop(props, "text").unwrap_or("");
            let text_size = s.account.text_size();
            let landed = kept.borrow().values().filter(|img| img.is_ready()).count();
            let mut h = DefaultHasher::new();
            (text_str, theme::look_key(k, s.account.color_theme(), text_size), landed, s.images.version()).hash(&mut h);
            let built = memo(format!("plugin-md-{plugin}-{id}"), h.finish(), || {
                let markdown = crate::reply::outside(text_str).images(s.images.file_loader(Some(project.to_owned()), kept));
                markdown.style(theme::markdown(k, text_size)).build(k)
            });
            col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(built)
        }
        other => text(format!("{other} is not a Comet element.")).font(crate::theme::text(13.0)).color(k.c.text_faint),
    }
}

fn item_view(s: &Comet, props: &Map<String, Value>, plugin: String, project: &str, frame: Frame, k: &Kit) -> El {
    let selected = props.get("selected").and_then(Value::as_bool) == Some(true);
    let on_select = handler(props, "onSelect");
    let href = prop(props, "href").map(str::to_owned);
    let image = prop(props, "image").and_then(|path| s.images.image_asset(Some(project), path, crate::images::FILE_POINTS));
    let lead = match image {
        Some(image) => Some(el().size(icons::SIZE, icons::SIZE).pixels_fit(image.pixels(), rune::SurfaceFit::Fit)),
        None => prop(props, "icon").and_then(catalog_icon).map(|found| icon(found, icons::SIZE).color(k.c.text_muted)),
    };
    let line = |name: &str| prop(props, name).map(|t| text(crate::format::one_line(t)).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate());
    let badge = props.get("badge").map(|b| {
        let words = b.get("text").and_then(Value::as_str).unwrap_or("");
        let (fill, ink) = match b.get("tint").and_then(Value::as_str) {
            Some("blue" | "purple") => (k.c.text_accent.alpha(0.14), k.c.text_accent),
            Some("green") => (k.c.success.bg, k.c.success.fg),
            Some("red") => (k.c.danger.bg, k.c.danger.fg),
            Some("orange") => (theme::claude().alpha(0.15), theme::claude()),
            _ => (k.c.layer_02, k.c.text_muted),
        };
        Badge::new(words).colors(fill, ink, None).build(k)
    });
    let out = href.is_some().then(|| icon(&ic::ARROW_UP_RIGHT, icons::SIZE).color(k.c.text_faint));
    let head = row().w_full().gap(8.0).items_center().child(text(prop(props, "title").unwrap_or("").to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0)).children(badge).children(out);
    let lines = col().grow(1.0).min_w(0.0).child(head).children(line("subtitle")).children(line("detail"));
    let lead = lead.map(|lead| el().h(20.0).center().child(lead));
    let (gap, px, py, radius, hover) = match frame {
        Frame::Card => (10.0, 8.0, 7.0, 7.0, k.c.bg_base),
        Frame::Pane | Frame::Panel => (8.0, 10.0, 8.0, 6.5, k.c.hover),
    };
    let item = match frame {
        Frame::Card => row().mx(-px),
        Frame::Pane | Frame::Panel => row().w_full(),
    };
    let item = item
        .gap(gap)
        .items_start()
        .px(px)
        .py(py)
        .radius(radius)
        .fill(if selected { k.c.layer_02 } else { rune::Color::TRANSPARENT })
        .children(lead)
        .child(lines);
    match (href, on_select) {
        (Some(url), _) => item.hover(hover).role("link").on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
            if let Err(e) = tx.open_url(&url) {
                s.toasts.show(e.to_string(), true);
            }
            s.fire(&plugin, on_select, Vec::new());
        }),
        (None, Some(_)) => item.hover(hover).role("button").on_press(move |s: &mut Comet| s.fire(&plugin, on_select, Vec::new())),
        (None, None) => item,
    }
}

fn catalog_icon(name: &str) -> Option<&'static rune::Icon> {
    static BY_NAME: OnceLock<HashMap<&'static str, &'static rune::Icon>> = OnceLock::new();
    BY_NAME.get_or_init(|| ic::ALL.iter().copied().map(|icon| (icon.name, icon)).collect()).get(name).copied()
}

fn input_view(s: &Comet, plugin: &str, id: u64, props: &Map<String, Value>, k: &Kit) -> El {
    let key = (plugin.to_owned(), id);
    let edit = s.plugins.inputs.get(&key).map(|f| f.edit.clone()).unwrap_or_else(|| TextEdit::new(prop(props, "value").unwrap_or("")));
    let multiline = props.get("multiline").and_then(Value::as_bool) == Some(true);
    let on_submit = handler(props, "onSubmit");
    let initial = prop(props, "value").unwrap_or("").to_owned();
    let (edit_key, submit_plugin) = (key.clone(), plugin.to_owned());
    let placeholder = prop(props, "placeholder").unwrap_or("").to_owned();
    // The plugin API names a field only by its placeholder.
    let field = text_input(&edit, crate::theme::text(13.0))
        .label(if placeholder.is_empty() { "Text field".to_owned() } else { placeholder.clone() })
        .w_full()
        .color(k.c.text_base)
        .placeholder(placeholder, k.c.text_faint)
        .caret(k.c.text_base, k.selection())
        .on_edit(move |s: &mut Comet| &mut s.plugins.inputs.entry(edit_key.clone()).or_insert_with(|| Field::new(&initial)).edit)
        .on_submit(move |s: &mut Comet, _| {
            if !multiline || s.cmd_held() {
                s.sync_plugin_inputs();
                s.fire(&submit_plugin, on_submit, Vec::new());
            }
        });
    let field = if multiline { field } else { field.single_line() };
    let field = col().w_full().min_h(if multiline { 72.0 } else { 0.0 }).px(11.0).py(8.0).radius(8.0).fill(k.c.layer_01).border(1.0, k.c.border_base).child(field);
    crate::keyboard::returning(field)
}

fn diff_view(s: &Comet, plugin: &str, id: u64, k: &Kit) -> El {
    let key = (plugin.to_owned(), id);
    let Some(diff) = s.plugins.diffs.get(&key) else { return el() };
    if diff.placed.state.files().is_empty() {
        return col().w_full().grow(1.0).center().child(text("No changes.").font(crate::theme::text(13.0)).color(k.c.text_faint));
    }
    let (get, get_mut, header_key, row_key) = (key.clone(), key.clone(), key.clone(), key.clone());
    let view_key = format!("plugin-diff-{plugin}-{id}");
    let dark = k.dark;
    let view = diff_view::view(move |s: &Comet| &s.plugins.diffs[&get].placed.state, move |s: &mut Comet| &mut s.plugins.diffs.get_mut(&get_mut).expect("a diff that showed").placed.state, dark)
        .key(view_key.clone())
        .decorate_row(move |s: &Comet, meta, row| {
            let Some(diff) = s.plugins.diffs.get(&row_key) else { return row };
            let row = crate::panel::divide(&diff.placed.state, &meta, row, dark);
            // A section with no files has the same first file as the next one, whose heading shows.
            let heading = diff.sections.iter().rfind(|heading| meta.kind == DiffRowKind::FileHeader && heading.file == meta.file);
            let Some(heading) = heading else { return row };
            let heading = DiffView::<Comet>::sticky_annotation(&diff.placed.state, section_heading(heading, crate::theme::kit(dark)));
            col().w_full().child(heading).child(row)
        })
        .file_header(move |s: &Comet, f: usize, collapsed: bool| {
            let Some(file) = s.plugins.diffs.get(&header_key).and_then(|d| d.placed.state.files().get(f)) else { return el() };
            let toggle_key = header_key.clone();
            let toggle = move |s: &mut Comet| {
                if let Some(diff) = s.plugins.diffs.get_mut(&toggle_key) {
                    diff.placed.state.set_collapsed(f, !collapsed);
                }
            };
            crate::panel::diff_file_header(crate::theme::kit(dark), file, collapsed, Vec::new(), toggle, None)
        })
        .build(s, crate::theme::review_kit(dark))
        .on_mount(move |s: &mut Comet, tx: &mut rune::Tx| {
            if !s.plugins.diffs.get_mut(&key).is_some_and(|diff| diff.placed.go_back(&view_key, tx)) {
                tx.live_only();
            }
        });
    col().w_full().grow(1.0).min_h(0.0).child(view)
}

fn section_heading(heading: &SectionHeading, k: &Kit) -> El {
    let label = heading.label.clone().map(|t| text(t).font(crate::theme::text(12.0)).color(k.c.text_faint).wrap());
    let title = text(heading.title.clone()).font(crate::theme::medium(14.0)).color(k.c.text_base).wrap();
    let note = heading.note.clone().map(|t| text(t).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap());
    col().w_full().role("heading").px(12.0).pt(14.0).pb(8.0).gap(2.0).children(label).child(title).children(note.map(|n| n.mt(4.0)))
}

fn messages_view(s: &Comet, plugin: &str, id: u64, props: &Map<String, Value>, k: &Kit) -> El {
    let items = props.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let now = format::now_ms();
    let look = theme::look_key(k, s.account.color_theme(), 13.0);
    let rows = items.iter().enumerate().map(|(index, m)| {
        let get = |name: &str| m.get(name).and_then(Value::as_str);
        let at = m.get("at").and_then(Value::as_f64).map(|at| format!(" · {}", format::message_time(at, now))).unwrap_or_default();
        let words = get("text").unwrap_or("");
        if get("kind") == Some("activity") {
            return row().w_full().justify_center().child(text(format!("{words}{at}")).font(crate::theme::text(12.0)).color(k.c.text_faint));
        }
        let incoming = m.get("incoming").and_then(Value::as_bool) == Some(true);
        let note = get("kind") == Some("note");
        let meta = format!("{}{}{at}", if note { "Private note · " } else { "" }, get("author").unwrap_or(""));
        let fill = if incoming {
            k.c.layer_02
        } else if note {
            theme::claude().alpha(0.15)
        } else {
            k.c.text_accent.alpha(0.14)
        };
        let column = col().w_full().gap(4.0);
        let column = if incoming { column.items_start() } else { column.items_end() };
        let mut h = DefaultHasher::new();
        (words, look).hash(&mut h);
        let body = memo(format!("plugin-msg-{plugin}-{id}-{index}"), h.finish(), || {
            crate::reply::outside(words).style(theme::markdown(k, 13.0)).build(k).shrink().min_w(0.0)
        });
        let bubble = el().shrink().min_w(0.0).radius(10.0).fill(fill).px(12.0).py(8.0).child(body);
        let room = el().w_frac(0.1);
        let line = if incoming { row().w_full().child(bubble).child(room) } else { row().w_full().justify_end().child(room).child(bubble) };
        column.child(text(meta).font(crate::theme::text(12.0)).color(k.c.text_faint)).child(line)
    });
    col().w_full().grow(1.0).min_h(0.0).gap(12.0).scroll(ScrollSpec { stick_bottom: true }).children(rows.collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops(json: serde_json::Value) -> Vec<UiOp> {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn a_node_removed_and_inserted_again_in_one_batch_stays() {
        let mut nodes = HashMap::new();
        apply_ops(&mut nodes, &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "root" },
            { "op": "create", "id": 2, "type": "text" },
            { "op": "text", "id": 3, "text": "a" },
            { "op": "insert", "parent": 1, "id": 2 },
            { "op": "insert", "parent": 2, "id": 3 },
            { "op": "remove", "parent": 2, "id": 3 },
            { "op": "insert", "parent": 2, "id": 3 }
        ])));
        assert_eq!(nodes[&2].children, [3]);
        apply_ops(&mut nodes, &ops(serde_json::json!([{ "op": "remove", "parent": 1, "id": 2 }])));
        assert!(!nodes.contains_key(&2) && !nodes.contains_key(&3), "a removed node goes with its children");
    }

    #[test]
    fn insert_before_places_a_node_and_moving_detaches_it() {
        let mut nodes = HashMap::new();
        apply_ops(&mut nodes, &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "stack" },
            { "op": "create", "id": 2, "type": "stack" },
            { "op": "create", "id": 3, "type": "button" },
            { "op": "create", "id": 4, "type": "button" },
            { "op": "insert", "parent": 1, "id": 3 },
            { "op": "insert", "parent": 1, "id": 4, "before": 3 },
            { "op": "insert", "parent": 2, "id": 3 },
            { "op": "set", "id": 4, "key": "label", "value": "Go" }
        ])));
        assert_eq!(nodes[&1].children, [4]);
        assert_eq!(nodes[&2].children, [3]);
        assert_eq!(nodes[&4].props["label"], "Go");
    }

    #[test]
    fn a_diff_node_parses_its_patch_again_only_when_it_changes_and_leaves_with_its_node() {
        let mut s = Comet::default();
        let patch = |line: &str| format!("diff --git a/a.rb b/a.rb\n--- a/a.rb\n+++ b/a.rb\n@@ -1 +1 @@\n-old\n+{line}\n");
        let first = patch("new");
        s.take_plugin_ops("p", &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "root" },
            { "op": "create", "id": 2, "type": "diff" },
            { "op": "set", "id": 2, "key": "patch", "value": first },
            { "op": "insert", "parent": 1, "id": 2 }
        ])), false);
        let key = ("p".to_owned(), 2);
        assert_eq!(s.plugins.diffs[&key].placed.state.files().len(), 1);
        s.plugins.diffs.get_mut(&key).unwrap().placed.state.set_collapsed(0, true);

        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "create", "id": 3, "type": "text" }, { "op": "insert", "parent": 1, "id": 3 }])), false);
        assert!(s.plugins.diffs[&key].placed.state.collapsed(0));

        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "set", "id": 2, "key": "patch", "value": patch("newer") }])), false);
        assert!(!s.plugins.diffs[&key].placed.state.collapsed(0), "a new patch parses again");

        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "remove", "parent": 1, "id": 2 }])), false);
        assert!(s.plugins.diffs.is_empty());
    }

    #[test]
    fn a_diff_node_with_sections_parses_each_and_heads_its_first_file() {
        let mut s = Comet::default();
        let patch = |file: &str| format!("diff --git a/{file} b/{file}\n--- a/{file}\n+++ b/{file}\n@@ -1 +1 @@\n-old\n+new\n");
        let sections = serde_json::json!([
            { "label": "Runtime · 1 of 2", "title": "Count attempts", "note": "A limiter counts them.", "patch": format!("{}{}", patch("a.ts"), patch("b.ts")) },
            { "title": "Test the limiter", "patch": patch("a.test.ts") }
        ]);
        s.take_plugin_ops("p", &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "root" },
            { "op": "create", "id": 2, "type": "diff" },
            { "op": "set", "id": 2, "key": "sections", "value": sections },
            { "op": "insert", "parent": 1, "id": 2 }
        ])), false);
        let key = ("p".to_owned(), 2);
        let diff = &s.plugins.diffs[&key];
        assert_eq!(diff.placed.state.files().iter().map(|f| f.path()).collect::<Vec<_>>(), ["a.ts", "b.ts", "a.test.ts"]);
        assert_eq!(diff.sections.iter().map(|h| (h.label.as_deref(), h.title.as_str(), h.note.as_deref())).collect::<Vec<_>>(), [
            (Some("Runtime · 1 of 2"), "Count attempts", Some("A limiter counts them.")),
            (None, "Test the limiter", None),
        ]);
        assert_eq!(diff.sections.iter().map(|h| h.file).collect::<Vec<_>>(), [0, 2]);

        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "set", "id": 2, "key": "sections", "value": [{ "title": "All", "patch": patch("c.ts") }] }])), false);
        assert_eq!(s.plugins.diffs[&key].placed.state.files().len(), 1);
    }

    /// A window whose pane shows a plugin's diff.
    fn guide(prop: &str, value: Value) -> rune::Runtime<Comet> {
        use crate::keyboard::tests::{get, message, window};
        let mut rt = window();
        let ops = serde_json::json!([
            { "op": "create", "id": 1, "type": "root" },
            { "op": "create", "id": 2, "type": "diff" },
            { "op": "set", "id": 2, "key": prop, "value": value },
            { "op": "insert", "parent": 1, "id": 2 }
        ]);
        get(&mut rt, message(serde_json::json!({ "type": "plugin.ops", "plugin": "guide", "reset": true, "ops": ops })));
        get(&mut rt, message(serde_json::json!({ "type": "layout", "tabId": "t", "layout": { "sidebar": null, "panels": [{ "id": "guide.p", "title": "Guide", "plugin": "guide", "root": 1 }], "cards": [] } })));
        get(&mut rt, message(serde_json::json!({ "type": "panel.show", "tabId": "t", "id": "guide.p" })));
        rt
    }

    #[test]
    fn a_plugin_s_diff_keeps_its_place_over_a_tab_switch() {
        use crate::keyboard::tests::settle;
        let patch = |file: &str| format!("--- a/{file}\n+++ b/{file}\n@@ -1 +1,101 @@\n one\n{}", "+two\n".repeat(100));
        let mut rt = guide("patch", format!("{}{}", patch("a"), patch("b")).into());
        let top = |rt: &rune::Runtime<Comet>| crate::diff_view::tests::top(rt, "plugin-diff-guide-2").0;
        let (x, y) = rt.find("plugin-diff-guide-2").unwrap();
        rt.wheel(x, y, -2500.0);
        settle(&mut rt);
        let place = top(&rt);
        assert_eq!(place.0.as_deref(), Some("Collapse b"));
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        assert!(rt.find("plugin-diff-guide-2").is_none());
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        settle(&mut rt);
        assert_eq!(top(&rt), place);
    }

    #[test]
    fn a_section_s_heading_is_above_its_first_file_and_does_not_scroll_sideways() {
        use crate::keyboard::tests::settle;
        let patch = |file: &str| format!("--- a/{file}\n+++ b/{file}\n@@ -1 +1 @@\n-old\n+{}\n", "wide ".repeat(100));
        let sections = serde_json::json!([
            { "title": "Nothing here", "patch": "" },
            { "title": "First", "patch": format!("{}{}", patch("a"), patch("b")) },
            { "title": "Second", "patch": patch("c") }
        ]);
        let mut rt = guide("sections", sections);
        let shown = |rt: &rune::Runtime<Comet>, words: &str| rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words) || e.label.as_deref() == Some(words)).map(|e| e.rect);
        let top = |words: &str| shown(&rt, words).unwrap_or_else(|| panic!("{words} shows"))[1];
        let tops = ["First", "Collapse a", "Collapse b", "Second", "Collapse c"].map(top);
        assert!(tops.is_sorted_by(|a, b| a < b), "{tops:?}");
        assert!(shown(&rt, "Nothing here").is_none());
        let (heading, line) = (shown(&rt, "First").unwrap(), shown(&rt, "old").unwrap());
        let (x, y) = rt.find("plugin-diff-guide-2").unwrap();
        rt.wheel_xy(x, y, -200.0, 0.0);
        settle(&mut rt);
        assert!(shown(&rt, "old").unwrap()[0] < line[0] - 100.0, "the code scrolls");
        assert!((shown(&rt, "First").unwrap()[0] - heading[0]).abs() < 0.5, "the heading does not");
    }

    #[test]
    fn a_markdown_node_lets_its_pictures_go_when_it_leaves() {
        let mut s = Comet::default();
        s.take_plugin_ops("p", &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "root" },
            { "op": "create", "id": 2, "type": "markdown" },
            { "op": "insert", "parent": 1, "id": 2 }
        ])), false);
        s.plugins.pictures.borrow_mut().entry(("p".to_owned(), 2)).or_default();
        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "set", "id": 2, "key": "text", "value": "![a](/tmp/a.png)" }])), false);
        assert_eq!(s.plugins.pictures.borrow().len(), 1, "a node that stays keeps its pictures");
        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "remove", "parent": 1, "id": 2 }])), false);
        assert!(s.plugins.pictures.borrow().is_empty());
    }

    fn field() -> rune::Runtime<Comet> {
        fn view(s: &Comet, _: &mut rune::Cx<Comet>) -> El {
            col().size(400.0, 200.0).child(col().key("field").w_full().child(input_view(s, "p", 1, &s.plugins.node("p", 1).unwrap().props, crate::theme::kit(true))))
        }
        let mut s = Comet::default();
        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "create", "id": 1, "type": "input" }, { "op": "set", "id": 1, "key": "value", "value": "" }, { "op": "set", "id": 1, "key": "onInput", "value": { "handler": 7 } }])), false);
        let mut rt = rune::Runtime::new(s, view, (400.0, 200.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(crate::shell::poll);
        rt.frame(0.0);
        let (x, y) = rt.find("field").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt
    }

    fn press(rt: &mut rune::Runtime<Comet>, letter: char) {
        rt.key(rune::KeyEvent { key: rune::Key::Text(letter.to_string()), mods: Default::default() });
        rt.frame(1.0 / 60.0);
    }

    fn set(rt: &mut rune::Runtime<Comet>, value: &str) {
        let ops = ops(serde_json::json!([{ "op": "set", "id": 1, "key": "value", "value": value }]));
        rt.update(move |s, _| s.take_plugin_ops("p", &ops, false));
        rt.frame(1.0 / 60.0);
    }

    fn typed(rt: &rune::Runtime<Comet>) -> &str {
        &rt.state.plugins.inputs[&("p".to_owned(), 1)].edit.text
    }

    fn heard(rt: &rune::Runtime<Comet>) -> Vec<String> {
        rt.state.sent().iter().filter(|m| m["type"] == "plugin.event" && m["handler"] == 7).map(|m| m["args"][0].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn a_field_keeps_every_letter_however_late_the_plugin_sets_them_back() {
        for late in 0..5 {
            for idle in 0..3 {
                let mut rt = field();
                let mut waiting = VecDeque::new();
                for letter in "abcdefghij".chars() {
                    press(&mut rt, letter);
                    for _ in 0..idle {
                        rt.frame(1.0 / 60.0);
                    }
                    waiting.extend(heard(&rt));
                    if waiting.len() > late {
                        set(&mut rt, &waiting.pop_front().unwrap());
                    }
                }
                rt.frame(1.0 / 60.0);
                waiting.extend(heard(&rt));
                for value in waiting {
                    set(&mut rt, &value);
                }
                assert_eq!(typed(&rt), "abcdefghij", "{late} values late, {idle} idle frames");
                assert!(rt.state.plugins.inputs.values().all(|f| f.sent.is_empty()), "each value came back");
            }
        }
    }

    #[test]
    fn a_value_the_plugin_sets_replaces_the_text() {
        let mut rt = field();
        for letter in "ab".chars() {
            press(&mut rt, letter);
            rt.frame(1.0 / 60.0);
        }
        for value in ["a", "ab", ""] {
            set(&mut rt, value);
        }
        assert_eq!(typed(&rt), "", "cleared, as after a submit");
        press(&mut rt, 'c');
        rt.frame(1.0 / 60.0);
        set(&mut rt, "C");
        assert_eq!(typed(&rt), "C", "changed, as by a plugin that upper-cases it");
    }

    #[test]
    fn a_plugin_that_sets_nothing_back_leaves_the_text_and_keeps_few_of_its_values() {
        let mut rt = field();
        for _ in 0..ECHOES_KEPT * 2 {
            press(&mut rt, 'x');
        }
        rt.frame(1.0 / 60.0);
        assert_eq!(typed(&rt).len(), ECHOES_KEPT * 2);
        assert_eq!(rt.state.plugins.inputs.values().next().unwrap().sent.len(), ECHOES_KEPT);
    }

    #[test]
    fn a_plugin_that_starts_again_starts_its_fields_again() {
        let mut rt = field();
        press(&mut rt, 'a');
        rt.state.take_plugin_ops("p", &[], true);
        assert!(rt.state.plugins.inputs.is_empty());
    }

    /// Node 1 holds node 2 and node 3, and node 2 holds node 4 and node 5.
    fn tree(outer: &str, inner: &str, leaf: &str) -> Comet {
        let mut s = Comet::default();
        s.take_plugin_ops("p", &ops(serde_json::json!([
            { "op": "create", "id": 1, "type": "stack" },
            { "op": "set", "id": 1, "key": "direction", "value": outer },
            { "op": "create", "id": 2, "type": "stack" },
            { "op": "set", "id": 2, "key": "direction", "value": inner },
            { "op": "create", "id": 3, "type": "button" },
            { "op": "create", "id": 4, "type": leaf },
            { "op": "create", "id": 5, "type": "button" },
            { "op": "insert", "parent": 2, "id": 4 },
            { "op": "insert", "parent": 2, "id": 5 },
            { "op": "insert", "parent": 1, "id": 2 },
            { "op": "insert", "parent": 1, "id": 3 }
        ])), false);
        s
    }

    #[test]
    fn a_row_collapses_only_when_a_child_is_tall() {
        let collapses = |s: &Comet, id| should_collapse_row(s, "p", s.plugins.node("p", id).unwrap());
        assert!(collapses(&tree("row", "column", "button"), 1), "a nested column");
        assert!(!collapses(&tree("row", "row", "button"), 1), "a nested row");
        assert!(collapses(&tree("row", "row", "markdown"), 2), "a block");
        assert!(!collapses(&tree("row", "row", "button"), 2), "buttons alone");
    }

    #[test]
    fn a_panel_finds_a_diff_in_itself_or_in_its_only_column() {
        let mut s = tree("column", "column", DIFF_NODE);
        assert!(panel_contains_diff(&s, "p", 2), "a direct child");
        assert!(!panel_contains_diff(&s, "p", 1), "the column has a sibling");
        s.take_plugin_ops("p", &ops(serde_json::json!([{ "op": "remove", "parent": 1, "id": 3 }])), false);
        assert!(panel_contains_diff(&s, "p", 1), "the only column");
        assert!(!panel_contains_diff(&tree("column", "column", "button"), "p", 2));
    }
}
