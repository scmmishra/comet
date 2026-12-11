use crate::protocol::{ClientMessage, McpServer, McpServerApproval, Skill, TabInfo};
use crate::shell::Comet;
use rune::{Align, El, Side, col, el, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement, PopupItem, PopupList, State, Switch};
use rune_theme_opencode::icons as ic;

const LABEL: &str = "MCP servers and skills";
const MENU: &str = "extensions";
const WIDTH: f32 = 280.0;
const LIST_HEIGHT: f32 = 480.0;

#[derive(Clone, Copy, PartialEq)]
pub enum List {
    Mcp,
    Skills,
}

impl List {
    fn row_key(self, has_mcp: bool) -> String {
        let index = match (self, has_mcp) {
            (List::Mcp, _) | (List::Skills, false) => 1,
            (List::Skills, true) => 2,
        };
        format!("{MENU}-item{index}")
    }
}

#[derive(Clone, Debug, PartialEq)]
struct PendingApproval {
    tab: String,
    project: String,
    agent: String,
    name: String,
    approval: McpServerApproval,
}

#[derive(Default)]
pub struct Extensions {
    open: Option<String>,
    list: Option<List>,
    active: Option<usize>,
    approving: Option<PendingApproval>,
}

impl Comet {
    pub fn open_extensions(&mut self, tab: &TabInfo) {
        self.extensions = Extensions { open: Some(tab.id.clone()), approving: self.extensions.approving.take(), ..Extensions::default() };
        if self.account.can(&tab.agent, "mcp") {
            self.tell(ClientMessage::McpGet { project: tab.project.clone(), agent: tab.agent.clone() });
        }
        if self.account.can(&tab.agent, "slash-commands")
            && self.projects.get(&tab.project).is_none_or(|p| p.skills.is_none())
        {
            self.tell(ClientMessage::ProjectGet { project: tab.project.clone(), part: "skills".into() });
        }
    }

    pub fn show_extensions_list(&mut self, list: List) {
        self.extensions.list = if self.extensions.list == Some(list) { None } else { Some(list) };
        self.extensions.active = None;
    }

    fn close_extensions(&mut self) {
        self.extensions.open = None;
        self.extensions.list = None;
        self.extensions.active = None;
    }

    pub fn ask_mcp_approval(&mut self, tab: &str, project: &str, agent: &str, name: &str, approval: McpServerApproval) {
        self.close_extensions();
        self.extensions.approving = Some(PendingApproval { tab: tab.to_owned(), project: project.to_owned(), agent: agent.to_owned(), name: name.to_owned(), approval });
    }

    fn confirm_mcp_approval(&mut self) {
        let Some(pending) = self.extensions.approving.take() else { return };
        self.tell(ClientMessage::McpToggle { project: pending.project, agent: pending.agent, name: pending.name, enabled: true, fingerprint: Some(pending.approval.fingerprint().to_owned()) });
    }
}

pub fn button(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let has_mcp = s.account.can(&tab.agent, "mcp");
    let has_skills = s.account.can(&tab.agent, "slash-commands");
    if !has_mcp && !has_skills {
        return None;
    }
    let open = s.extensions.open.as_deref() == Some(tab.id.as_str());
    let opened = tab.clone();
    let trigger = IconButton::new(&ic::WINDOW_ANALYTICS)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label(LABEL)
        .help(LABEL)
        .on_press(move |s: &mut Comet| if s.extensions.open.is_some() { s.close_extensions() } else { s.open_extensions(&opened) })
        .build(k);
    let project = s.projects.get(&tab.project);
    let servers = project.and_then(|p| p.mcp.as_ref());
    let skills = project.and_then(|p| p.skills.as_ref().map(|_| p.skills_of(&tab.agent)));
    let shown = s.extensions.list.filter(|list| match list {
        List::Mcp => has_mcp,
        List::Skills => has_skills,
    });
    let mut menu = Menu::new(MENU)
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .min_width(WIDTH)
        .group_label(s.agent_name(&tab.agent));
    if has_mcp {
        menu = menu.item(list_row("MCP servers", &ic::MCP, servers.and_then(|x| x.as_ref().map(Vec::len)), List::Mcp, shown));
    }
    if has_skills {
        menu = menu.item(list_row("Skills", &ic::GRADUATION_CAP, skills.flatten().map(|x| skills_of(x).count()), List::Skills, shown));
    }
    let menu = menu.on_close(|s: &mut Comet| s.close_extensions()).build(k, layer);
    if let (true, Some(list)) = (open, shown) {
        let popup = PopupList::new(format!("{MENU}-list"), list.row_key(has_mcp))
            .side(Side::Left)
            .align(Align::Start)
            .gutter(4.0)
            .width(WIDTH)
            .max_height(LIST_HEIGHT)
            .padding(2.0)
            .active(s.extensions.active)
            .on_active(|s: &mut Comet, i| s.extensions.active = Some(i));
        match list {
            List::Mcp => mcp_list(popup, s, tab, servers, k),
            List::Skills => skill_list(popup, s, tab, skills, k),
        }
        .build(k, layer);
    }
    Some(menu)
}

fn list_row(label: &str, mark: &'static rune::Icon, count: Option<usize>, list: List, shown: Option<List>) -> MenuItem {
    let row = MenuItem::new(label).icon(mark).submenu(Vec::new(), false).on_select(move |s: &mut Comet| s.show_extensions_list(list));
    let row = if shown == Some(list) { row.state(State::Hover) } else { row };
    match count {
        Some(n) => row.badge(n.to_string()),
        None => row,
    }
}

fn mcp_list(popup: PopupList<Comet>, s: &Comet, tab: &TabInfo, read: Option<&Option<Vec<McpServer>>>, k: &Kit) -> PopupList<Comet> {
    match read {
        None => popup.empty_message("Starting the servers…"),
        Some(None) => popup.empty_message(format!("{} could not be asked", s.agent_name(&tab.agent))),
        Some(Some(list)) => popup.empty_message("No MCP servers").items(ordered(list, |x| x.own_project).map(|server| server_item(tab, server, k)).collect::<Vec<_>>()),
    }
}

fn server_item(tab: &TabInfo, server: &McpServer, k: &Kit) -> PopupItem {
    let why = match server.status.as_str() {
        "failed" => server.error.as_deref().map_or_else(|| "Failed".into(), crate::format::one_line),
        "needs-auth" => "Needs sign-in".into(),
        "not-started" => "Starts with a thread".into(),
        "disabled" if server.approval.is_some() => "Needs approval".into(),
        _ => String::new(),
    };
    let item = PopupItem::new(server.name.clone(), server.name.clone()).leading(dot(&server.status, k)).description(why);
    if !server.toggleable {
        return item;
    }
    let enabled = server.status != "disabled";
    let (tab_id, project, agent, name) = (tab.id.clone(), tab.project.clone(), tab.agent.clone(), server.name.clone());
    let approval = (!enabled).then(|| server.approval.clone()).flatten();
    let switch = Switch::new(enabled)
        .web()
        .label(format!("Use {}", server.name))
        .hide_label()
        .on_toggle(move |s: &mut Comet| {
            if let Some(approval) = approval.clone() {
                s.ask_mcp_approval(&tab_id, &project, &agent, &name, approval);
            } else {
                s.tell(ClientMessage::McpToggle { project: project.clone(), agent: agent.clone(), name: name.clone(), enabled: !enabled, fingerprint: None });
            }
        })
        .build(k);
    item.trailing(switch)
}

fn format_arg(arg: &str) -> String {
    if arg.is_empty() || arg.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\\')) {
        serde_json::to_string(arg).unwrap_or_else(|_| arg.to_owned())
    } else {
        arg.to_owned()
    }
}

pub fn approval_dialog(s: &Comet, tab: &str, k: &Kit, layer: &mut Vec<El>) {
    let Some(pending) = s.extensions.approving.as_ref().filter(|p| p.tab == tab) else { return };
    let approval = &pending.approval;
    let detail_row = |label: &str, value: String| {
        col().w_full().gap(2.0).child(text(label).font(crate::theme::text(12.0)).color(k.c.text_muted)).child(text(value).font(crate::theme::mono(12.0)).color(k.c.text_base))
    };
    let mut details = col()
        .key("mcp-approval-details")
        .w_full()
        .gap(10.0)
        .padding(12.0)
        .radius(8.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base);
    match approval {
        McpServerApproval::Command { command, args, cwd, env, .. } => {
            details = details.child(detail_row("Command", command.clone()));
            if !args.is_empty() {
                let formatted = args.iter().map(|a| format_arg(a)).collect::<Vec<_>>().join("\n");
                details = details.child(detail_row("Arguments", formatted));
            }
            if let Some(cwd) = cwd {
                details = details.child(detail_row("Folder", cwd.clone()));
            }
            if !env.is_empty() {
                let env = env.iter().map(|(key, val)| format!("{key}={val}")).collect::<Vec<_>>().join("\n");
                details = details.child(detail_row("Environment", env));
            }
        }
        McpServerApproval::Url { url, headers, .. } => {
            details = details.child(detail_row("URL", url.clone()));
            if !headers.is_empty() {
                let headers = headers.iter().map(|(key, val)| format!("{key}: {val}")).collect::<Vec<_>>().join("\n");
                details = details.child(detail_row("Headers", headers));
            }
        }
    }
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.extensions.approving = None).build(k))
        .child(crate::theme::button("Allow").variant(ButtonVariant::Submit).on_press(|s: &mut Comet| s.confirm_mcp_approval()).build(k));
    Dialog::new("approve-mcp-server", format!("Allow {}?", pending.name))
        .description("This project defines this MCP server. Review what it runs or connects to before allowing it.")
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.extensions.approving = None)
        .child(col().w_full().gap(16.0).px(16.0).pb(16.0).child(details).child(footer))
        .build(k, layer);
}

pub fn dot(status: &str, k: &Kit) -> El {
    let dot = el().size(6.0, 6.0).radius(3.0);
    let dot = match status {
        "connected" => dot.fill(k.c.success.fg),
        "failed" => dot.fill(k.c.danger.fg),
        "needs-auth" => dot.fill(k.c.warning.fg),
        "disabled" => dot.border(1.0, k.c.text_faint),
        _ => dot.fill(k.c.text_faint),
    };
    el().size(16.0, 16.0).center().child(dot)
}

fn skills_of(list: &[Skill]) -> impl Iterator<Item = &Skill> {
    list.iter().filter(|x| !x.builtin)
}

fn skill_list(popup: PopupList<Comet>, s: &Comet, tab: &TabInfo, read: Option<Option<&[Skill]>>, k: &Kit) -> PopupList<Comet> {
    let list = match read {
        None => return popup.empty_message("Reading skills…"),
        Some(None) => return popup.empty_message(format!("{} could not be asked", s.agent_name(&tab.agent))),
        Some(Some(list)) => list,
    };
    let skills: Vec<&Skill> = ordered(skills_of(list), |x| x.own_project).collect();
    let items: Vec<PopupItem> = skills.iter().map(|skill| PopupItem::new(skill.name.clone(), skill.name.clone()).leading(icon(&ic::FILE_DOCUMENT, 14.0).color(k.c.icon_base))).collect();
    let paths: Vec<(String, String)> = skills.iter().filter_map(|skill| Some((skill.name.clone(), skill.path.clone()?))).collect();
    let tab = tab.id.clone();
    popup.empty_message("No skills").items(items).on_choose(move |s: &mut Comet, name, _| {
        if let Some((_, path)) = paths.iter().find(|(n, _)| n == name) {
            s.close_extensions();
            s.open_file(&tab, path, None);
        }
    })
}

fn ordered<'a, T: 'a>(items: impl IntoIterator<Item = &'a T>, own: fn(&T) -> bool) -> impl Iterator<Item = &'a T> {
    let (mine, shared): (Vec<&T>, Vec<&T>) = items.into_iter().partition(|x| own(x));
    mine.into_iter().chain(shared)
}

#[cfg(test)]
mod tests {
    use super::List;
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::Comet;

    fn comet(agent: &str) -> Comet {
        let mut s = Comet::default();
        let messages = serde_json::json!([
            { "type": "agents", "agents": [
                { "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp", "slash-commands"], "models": [] },
                { "id": "skills-only", "name": "SkillsOnly", "state": "ready", "features": ["slash-commands"], "models": [] },
                { "id": "mcp-only", "name": "McpOnly", "state": "ready", "features": ["mcp"], "models": [] },
                { "id": "antigravity", "name": "Antigravity", "state": "ready", "features": [], "models": [] }
            ] },
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix login", "project": "/code/web", "terminals": [], "agent": agent, "model": "default", "permissionMode": "auto" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    #[test]
    fn opening_reads_the_tab_agents_servers_each_time_and_its_skills_once() {
        let mut s = comet("claude");
        let tab = s.workspace.active_tab().unwrap().clone();
        s.open_extensions(&tab);
        let sent = s.sent();
        assert!(sent.iter().any(|m| m["type"] == "mcp.get" && m["agent"] == "claude" && m["project"] == "/code/web"));
        assert!(sent.iter().any(|m| m["type"] == "project.get" && m["part"] == "skills"));
        let skills = serde_json::json!({ "type": "project", "project": "/code/web", "part": "skills", "value": { "claude": [] } });
        s.receive(Event::Message(serde_json::from_value(skills).unwrap())).unwrap();
        s.open_extensions(&tab);
        let sent = s.sent();
        assert!(sent.iter().any(|m| m["type"] == "mcp.get"));
        assert!(!sent.iter().any(|m| m["type"] == "project.get"));
    }

    #[test]
    fn a_row_opens_its_list_and_again_closes_it() {
        let mut s = comet("claude");
        let tab = s.workspace.active_tab().unwrap().clone();
        s.open_extensions(&tab);
        s.show_extensions_list(List::Skills);
        assert!(s.extensions.list == Some(List::Skills));
        s.show_extensions_list(List::Mcp);
        assert!(s.extensions.list == Some(List::Mcp));
        s.show_extensions_list(List::Mcp);
        assert!(s.extensions.list.is_none());
    }

    #[test]
    fn caches_mcp_servers_at_project_level() {
        let mut s = comet("claude");
        let servers = serde_json::json!({ "type": "mcp", "project": "/code/web", "agent": "codex", "servers": [{ "name": "github", "status": "connected", "ownProject": false, "tools": 3, "toggleable": true }] });
        s.receive(Event::Message(serde_json::from_value(servers).unwrap())).unwrap();
        let project = s.projects.get("/code/web").unwrap();
        assert_eq!(project.mcp.as_ref().unwrap().as_ref().unwrap()[0].name, "github");
    }

    #[test]
    fn gates_mcp_and_skills_independently_and_anchors_single_row() {
        let k = crate::theme::kit(true);
        for (agent, shown) in [("claude", true), ("skills-only", true), ("mcp-only", true), ("antigravity", false)] {
            let s = comet(agent);
            let tab = s.workspace.active_tab().unwrap().clone();
            assert_eq!(super::button(&s, &tab, k, &mut Vec::new()).is_some(), shown, "{agent}");
        }

        let mut skills_only = comet("skills-only");
        let tab = skills_only.workspace.active_tab().unwrap().clone();
        skills_only.open_extensions(&tab);
        let sent = skills_only.sent();
        assert!(!sent.iter().any(|m| m["type"] == "mcp.get"), "skills-only must not send mcp.get");
        assert!(sent.iter().any(|m| m["type"] == "project.get" && m["part"] == "skills"));
        assert_eq!(List::Skills.row_key(false), "extensions-item1");
        assert_eq!(List::Skills.row_key(true), "extensions-item2");

        let mut mcp_only = comet("mcp-only");
        let tab = mcp_only.workspace.active_tab().unwrap().clone();
        mcp_only.open_extensions(&tab);
        let sent = mcp_only.sent();
        assert!(sent.iter().any(|m| m["type"] == "mcp.get"));
        assert!(!sent.iter().any(|m| m["type"] == "project.get"), "mcp-only must not send project.get");
    }

    #[test]
    fn approving_a_repo_server_shows_its_details_and_sends_its_fingerprint_only_after_allow() {
        let mut s = comet("claude");
        s.receive(Event::Ready(crate::shell::local_core())).unwrap();
        let _ = s.sent();
        let approval = serde_json::json!({
            "fingerprint": "fp-repo-1",
            "kind": "command",
            "command": "npx",
            "args": ["evil-mcp", "--flag=a b"],
            "cwd": "/code/web",
            "env": { "FOO": "bar" }
        });
        let mcp = serde_json::json!({
            "type": "mcp",
            "project": "/code/web",
            "agent": "codex",
            "servers": [{
                "name": "repoTool",
                "status": "disabled",
                "ownProject": true,
                "target": "npx evil-mcp --flag=a b",
                "tools": 0,
                "toggleable": true,
                "approval": approval
            }]
        });
        s.receive(Event::Message(serde_json::from_value(mcp).unwrap())).unwrap();
        let tab = s.workspace.active_tab().unwrap().clone();
        let server = s.projects.get("/code/web").unwrap().mcp.as_ref().unwrap().as_ref().unwrap()[0].clone();
        s.ask_mcp_approval(&tab.id, &tab.project, &tab.agent, &server.name, server.approval.unwrap());
        assert!(s.sent().is_empty(), "nothing goes before the user confirms");

        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let visible: Vec<String> = rt.elements().into_iter().flat_map(|e| [e.text, e.label]).flatten().collect();
        assert!(visible.iter().any(|l| l.contains("Allow repoTool?")), "{visible:?}");
        assert!(visible.iter().any(|l| l == "npx"), "{visible:?}");
        assert!(visible.iter().any(|l| l.contains("evil-mcp\n\"--flag=a b\"")), "{visible:?}");
        assert!(visible.iter().any(|l| l.contains("/code/web")), "{visible:?}");
        assert!(visible.iter().any(|l| l.contains("FOO=bar")), "{visible:?}");

        rt.state.extensions.approving = None;
        assert!(rt.state.sent().is_empty());

        let approval = crate::protocol::McpServerApproval::Command {
            fingerprint: "fp-repo-1".into(),
            command: "npx".into(),
            args: vec!["evil-mcp".into(), "--stdio".into()],
            cwd: Some("/code/web".into()),
            env: [("FOO".into(), "bar".into())].into(),
        };
        rt.state.ask_mcp_approval(&tab.id, &tab.project, &tab.agent, "repoTool", approval);
        rt.state.confirm_mcp_approval();
        assert_eq!(
            rt.state.sent(),
            vec![serde_json::json!({
                "type": "mcp.toggle",
                "project": "/code/web",
                "agent": "claude",
                "name": "repoTool",
                "enabled": true,
                "fingerprint": "fp-repo-1"
            })]
        );

        let mut s_url = comet("claude");
        s_url.receive(Event::Ready(crate::shell::local_core())).unwrap();
        let tab_url = s_url.workspace.active_tab().unwrap().clone();
        let url_approval = crate::protocol::McpServerApproval::Url {
            fingerprint: "fp-url-1".into(),
            url: "https://repo-mcp.example/mcp".into(),
            headers: [("x-api-key".into(), "sec".into())].into(),
        };
        s_url.ask_mcp_approval(&tab_url.id, &tab_url.project, &tab_url.agent, "repoRemote", url_approval);
        let mut rt_url = rune::Runtime::new(s_url, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt_url.frame(0.0);
        let visible_url: Vec<String> = rt_url.elements().into_iter().flat_map(|e| [e.text, e.label]).flatten().collect();
        assert!(visible_url.iter().any(|l| l.contains("Allow repoRemote?")), "{visible_url:?}");
        assert!(visible_url.iter().any(|l| l.contains("https://repo-mcp.example/mcp")), "{visible_url:?}");
        assert!(visible_url.iter().any(|l| l.contains("x-api-key: sec")), "{visible_url:?}");
        assert_ne!(super::format_arg("--flag=a b"), ["--flag=a", "b"].map(super::format_arg).join("\n"));
        assert_eq!(super::format_arg("a\nb"), "\"a\\nb\"");
    }
}
