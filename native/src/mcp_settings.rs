use crate::confirm::question;
use crate::protocol::{ClientMessage, McpServerForm, McpServerListing};
use crate::settings::{SPINNER, body, compact_list, header, list, problem_note, setting, title, working_button};
use crate::shell::Comet;
use crate::theme::small_button;
use rune::{El, ScrollSpec, TextEdit, Tx, col, el, row, text};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use rune_kit::{ButtonVariant, Field, IconButton, IconButtonVariant, Kit, SegmentedControl, Spinner, Switch, TextArea, TextInput};
use rune_theme_opencode::icons as ic;

const NAME: &str = "mcp-name";
const COMMAND: &str = "mcp-command";
const ENV: &str = "mcp-env";
const URL: &str = "mcp-url";
const HEADERS: &str = "mcp-headers";
const ROW: f32 = 40.0;
const NAME_WIDTH: f32 = 150.0;
const LEAVING: f32 = 0.4;
const TOOL_ROW: f32 = 26.0;
const TOOLS_MAX: f32 = 240.0;
const TOOL_NAME_WIDTH: f32 = 200.0;
const TOOLS_INSET: f32 = 42.0;
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Default)]
pub struct McpPage {
    servers: Option<Vec<McpServerListing>>,
    problem: Option<String>,
    job: Option<ClientMessage>,
    form: Option<Form>,
    open: HashSet<String>,
    oauth: HashMap<String, OAuthPending>,
}

struct OAuthPending {
    listener: crate::oauth::Listener,
    opened: bool,
    // A listing sent before the core took the sign-in shows the server idle. Only once the core
    // reported it signing in does an idle listing mean the sign-in ended.
    seen: bool,
}

struct Form {
    previous: Option<String>,
    url: bool,
    saving: bool,
    error: Option<String>,
}

impl McpPage {
    pub fn forget_asked(&mut self) {
        self.job = None;
        self.oauth.clear();
        if let Some(form) = &mut self.form {
            form.saving = false;
        }
    }
}

impl Comet {
    pub fn mcp_error(&mut self, message: &str) {
        let page = &mut self.settings.mcp;
        let matched_job = matches!(&page.job, Some(ClientMessage::McpServerSignIn { name, .. }) if message == format!("Comet could not sign in to {name}"));
        let mut dropped = false;
        page.oauth.retain(|name, pending| {
            let matches = !pending.seen && message == format!("Comet could not sign in to {name}");
            if matches {
                dropped = true;
            }
            !matches
        });
        if matched_job || dropped {
            page.job = None;
        }
    }

    pub fn take_mcp_servers(&mut self, servers: Vec<McpServerListing>, problem: Option<String>, tx: Option<&mut Tx>) {
        let page = &mut self.settings.mcp;
        page.open.retain(|name| servers.iter().any(|server| server.name == *name));
        for server in servers.iter().filter(|server| server.signing_in) {
            if let Some(pending) = page.oauth.get_mut(&server.name) {
                pending.seen = true;
            }
        }
        page.oauth.retain(|name, pending| {
            let server = servers.iter().find(|server| server.name == *name);
            !pending.listener.is_done()
                && server.is_some_and(|server| {
                    server.signing_in
                        || (!pending.seen
                            && matches!(server.form, McpServerForm::Url { .. })
                            && server.status != "connected"
                            && server.status != "failed"
                            && server.status != "disabled")
                })
        });
        let mut unopened = Vec::new();
        for server in servers.iter().filter(|server| server.signing_in) {
            if let (Some(link), Some(pending)) = (&server.sign_in_link, page.oauth.get_mut(&server.name))
                && !pending.opened
            {
                pending.opened = true;
                unopened.push(link.clone());
            }
        }
        page.servers = Some(servers);
        page.problem = problem;
        page.job = None;
        if let Some(tx) = tx {
            for link in unopened {
                if let Err(error) = tx.open_url(&link) {
                    self.toasts.error("Comet could not open the sign-in page".into(), Some(error.to_string()));
                }
            }
        }
    }

    pub fn mcp_saved(&mut self, error: Option<String>) {
        match (error, self.settings.mcp.form.as_mut()) {
            (Some(error), Some(form)) => {
                form.saving = false;
                form.error = Some(error);
            }
            (None, Some(_)) => self.close_mcp_form(),
            (_, None) => {}
        }
    }

    fn run_mcp_job(&mut self, job: ClientMessage) {
        if self.settings.mcp.job.is_some() {
            return;
        }
        self.tell(job.clone());
        self.settings.mcp.job = Some(job);
    }

    pub(crate) fn toggle_mcp_tools(&mut self, name: &str) {
        let open = &mut self.settings.mcp.open;
        if !open.remove(name) {
            open.insert(name.to_owned());
        }
    }

    fn start_mcp_server(&mut self, name: &str) {
        self.settings.mcp.open.insert(name.to_owned());
        self.run_mcp_job(ClientMessage::McpServerStart { name: name.to_owned() });
    }

    fn start_mcp_sign_in(&mut self, name: &str) {
        if self.settings.mcp.job.is_some() {
            return;
        }
        match crate::oauth::listen(name.to_owned(), self.core_clone(), SIGN_IN_TIMEOUT) {
            Ok(listener) => {
                let redirect_uri = listener.redirect_uri.clone();
                self.settings.mcp.oauth.insert(name.to_owned(), OAuthPending { listener, opened: false, seen: false });
                self.run_mcp_job(ClientMessage::McpServerSignIn { name: name.to_owned(), redirect_uri: Some(redirect_uri) });
            }
            Err(error) => self.toasts.error("Comet could not start sign-in".into(), Some(error)),
        }
    }

    fn cancel_mcp_sign_in(&mut self, name: &str) {
        self.settings.mcp.oauth.remove(name);
        self.run_mcp_job(ClientMessage::McpServerCancel { name: name.to_owned() });
    }

    pub fn open_mcp_form(&mut self, server: Option<&McpServerListing>) {
        let (url, values) = match server.map(|x| &x.form) {
            Some(McpServerForm::Url { url, headers }) => (true, [String::new(), String::new(), url.clone(), headers.clone()]),
            Some(McpServerForm::Command { command, env }) => (false, [command.clone(), env.clone(), String::new(), String::new()]),
            None => (false, Default::default()),
        };
        let fields = &mut self.settings.fields;
        fields.insert(NAME.into(), TextEdit::new(server.map(|x| x.name.clone()).unwrap_or_default()));
        for (key, value) in [COMMAND, ENV, URL, HEADERS].into_iter().zip(values) {
            fields.insert(key.into(), TextEdit::new(value));
        }
        self.settings.mcp.form = Some(Form { previous: server.map(|x| x.name.clone()), url, saving: false, error: None });
    }

    fn close_mcp_form(&mut self) {
        self.settings.mcp.form = None;
        for key in [NAME, COMMAND, ENV, URL, HEADERS] {
            self.settings.fields.remove(key);
        }
    }

    fn save_mcp_server(&mut self) {
        let typed = |key: &str| self.settings.fields.get(key).map(|e| e.text.clone()).unwrap_or_default();
        let (name, command, env, url, headers) = (typed(NAME), typed(COMMAND), typed(ENV), typed(URL), typed(HEADERS));
        let Some(form) = self.settings.mcp.form.as_mut().filter(|f| !f.saving) else {
            return;
        };
        let server = if form.url { McpServerForm::Url { url, headers } } else { McpServerForm::Command { command, env } };
        form.saving = true;
        form.error = None;
        let previous = form.previous.clone();
        self.tell(ClientMessage::McpServerSave { previous, name, form: server });
    }
}

pub fn page(s: &Comet, k: &Kit) -> El {
    let page = &s.settings.mcp;
    let mut sections = Vec::new();
    match &page.form {
        Some(form) => sections.push(form_card(s, form, k)),
        None => {
            let add = small_button("Add server").variant(ButtonVariant::Contrast).on_press(|s: &mut Comet| s.open_mcp_form(None)).build(k);
            sections.push(list(k, vec![setting(k, title(k, "Add a server"), Some("A command that Comet starts, or the URL of a remote server.".into()), Some(add))]));
        }
    }
    sections.extend(problem_note(&page.problem, k));
    match &page.servers {
        None => sections.push(row().gap(8.0).items_center().child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k)).child(text("Reading the servers…").font(crate::theme::text(13.0)).color(k.c.text_faint))),
        Some(servers) if servers.is_empty() => {
            if page.problem.is_none() {
                sections.push(text("No servers yet.").font(crate::theme::text(13.0)).color(k.c.text_faint));
            }
        }
        Some(servers) => sections.push(compact_list(k, servers.iter().map(|server| server_row(s, server, k)).collect())),
    }
    col()
        .w_full()
        .child(header(k, "MCP servers", "Servers that every agent in Comet can use. Comet starts each one and passes its tools to the agent. A project can turn a server off in its tab."))
        .child(body(sections))
}

fn form_card(s: &Comet, form: &Form, k: &Kit) -> El {
    let edit = |key: &str| s.settings.fields.get(key).cloned().unwrap_or_else(|| TextEdit::new(""));
    let input = |key: &'static str, label: &str, placeholder: &str| {
        TextInput::new(&edit(key))
            .label(label)
            .placeholder(placeholder)
            .width(None)
            .spellcheck(false)
            .on_edit(move |s: &mut Comet| s.settings.fields.entry(key.into()).or_insert_with(|| TextEdit::new("")))
            .on_submit(|s: &mut Comet, _| s.save_mcp_server())
            .build(k)
    };
    let lines = |key: &'static str, label: &str, placeholder: &str| {
        TextArea::new(&edit(key))
            .label(label)
            .placeholder(placeholder)
            .width(None)
            .auto_grow(2, 6)
            .spellcheck(false)
            .on_edit(move |s: &mut Comet| s.settings.fields.entry(key.into()).or_insert_with(|| TextEdit::new("")))
            .build(k)
    };
    let kind = SegmentedControl::new(&["Command", "URL"], Some(usize::from(form.url)))
        .label("Server type")
        .fit()
        .on_pick(|s: &mut Comet, i, _| {
            if let Some(form) = s.settings.mcp.form.as_mut() {
                form.url = i == 1;
            }
        })
        .build(k);
    let name = Field::new().label("Name").control(input(NAME, "Name", "github")).build(k);
    let (target, extra) = if form.url {
        (
            Field::new().label("URL").control(input(URL, "URL", "https://mcp.example.com/mcp")).build(k),
            Field::new().label("Headers").suffix("One Name: value a line. Leave it empty for a server that asks you to sign in.").control(lines(HEADERS, "Headers", "Authorization: Bearer …")).build(k),
        )
    } else {
        (
            Field::new().label("Command").suffix("Comet runs it in the folder of each project that uses it.").control(input(COMMAND, "Command", "npx -y @modelcontextprotocol/server-github")).build(k),
            Field::new().label("Environment").suffix("One NAME=value a line.").control(lines(ENV, "Environment", "GITHUB_TOKEN=…")).build(k),
        )
    };
    let heading = match &form.previous {
        Some(name) => format!("Edit {name}"),
        None => "Add a server".into(),
    };
    let save = working_button(k, "Save", "Saving", form.saving, false, ButtonVariant::Contrast).on_press(|s: &mut Comet| s.save_mcp_server()).build(k);
    let cancel = small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.close_mcp_form()).build(k);
    col()
        .key("mcp-form")
        .on_escape(|s: &mut Comet, _| s.close_mcp_form())
        .w_full()
        .gap(16.0)
        .px(20.0)
        .py(20.0)
        .radius(8.0)
        .fill(k.c.layer_01)
        .border(0.5, k.c.border_muted)
        .child(row().w_full().items_center().child(title(k, &heading)).child(el().grow(1.0)).child(kind))
        .child(name)
        .child(target)
        .child(extra)
        .children(form.error.clone().map(|error| text(error).font(crate::theme::text(13.0)).color(k.c.danger.fg).wrap()))
        .child(row().w_full().gap(8.0).items_center().child(el().grow(1.0)).child(cancel).child(save))
}

fn job_server(job: &ClientMessage) -> Option<&str> {
    match job {
        ClientMessage::McpServerRemove { name } | ClientMessage::McpServerEnable { name, .. } | ClientMessage::McpServerSignIn { name, .. } | ClientMessage::McpServerSignOut { name } | ClientMessage::McpServerCancel { name } | ClientMessage::McpServerStart { name } => Some(name),
        _ => None,
    }
}

fn server_row(s: &Comet, server: &McpServerListing, k: &Kit) -> El {
    let page = &s.settings.mcp;
    let job = page.job.as_ref();
    let leaving = matches!(job, Some(ClientMessage::McpServerRemove { name }) if *name == server.name);
    let working = server.signing_in || server.status == "pending" || job.and_then(job_server) == Some(server.name.as_str());
    let lead = if working { Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k) } else { crate::extensions::dot(&server.status, k) };
    let detail = match (&server.status[..], &server.error) {
        ("failed", Some(error)) => text(crate::format::one_line(error)).color(k.c.danger.fg).help(error.clone()),
        _ => text(server.target.clone()).color(k.c.text_muted),
    };
    let about = format!("mcp-{}", server.name);
    let side = if s.asks(&about) {
        let name = server.name.clone();
        question(&about, format!("Remove {name}?"), "Remove", move |s| s.run_mcp_job(ClientMessage::McpServerRemove { name: name.clone() }), k)
    } else {
        actions(s, server, about, k)
    };
    let has_tools = server.status == "connected" && !server.tools.is_empty();
    let open = has_tools && page.open.contains(&server.name);
    let mut summary = row()
        .key(format!("mcp-summary-{}", server.name))
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .gap(12.0)
        .items_center()
        .child(text(server.name.clone()).font(crate::theme::medium(13.0)).color(k.c.text_base).truncate().w(NAME_WIDTH))
        .child(detail.font(crate::theme::text(13.0)).truncate().grow(1.0).min_w(0.0));
    if has_tools {
        let name = server.name.clone();
        summary = summary.role("button").label(format!("{} tools", server.name)).focusable(true).expanded(open).on_press(move |s: &mut Comet| s.toggle_mcp_tools(&name));
    }
    let mut line = row()
        .key(format!("mcp-{}", server.name))
        .w_full()
        .h(ROW)
        .gap(12.0)
        .items_center()
        .pl(14.0)
        .pr(6.0)
        .opacity(if leaving { LEAVING } else { 1.0 })
        .child(el().size(16.0, 16.0).center().child(lead))
        .child(summary)
        .child(side);
    if !leaving {
        line = line.hover_group().hover(k.c.hover);
    }
    col().w_full().child(line).children(open.then(|| tools(server, k)))
}

fn tools(server: &McpServerListing, k: &Kit) -> El {
    let rows = server.tools.iter().map(|tool| {
        row()
            .w_full()
            .h(TOOL_ROW)
            .gap(12.0)
            .items_center()
            .child(text(tool.name.clone()).font(crate::theme::mono(12.0)).color(k.c.text_base).truncate().w(TOOL_NAME_WIDTH).help_when_truncated(tool.name.clone()))
            .child(text(tool.description.clone()).font(crate::theme::text(12.0)).color(k.c.text_muted).truncate().grow(1.0).min_w(0.0).help_when_truncated(tool.description.clone()))
    });
    col()
        .key(format!("mcp-tools-{}", server.name))
        .w_full()
        .max_h(TOOLS_MAX)
        .scroll(ScrollSpec { stick_bottom: false })
        .pl(TOOLS_INSET)
        .pr(14.0)
        .pb(8.0)
        .children(rows.collect::<Vec<_>>())
}

fn actions(s: &Comet, server: &McpServerListing, about: String, k: &Kit) -> El {
    let busy = s.settings.mcp.job.is_some();
    let named = |message: fn(String) -> ClientMessage| {
        let name = server.name.clone();
        move |s: &mut Comet| s.run_mcp_job(message(name.clone()))
    };
    let mut parts: Vec<El> = Vec::new();
    if server.signing_in {
        if let Some(link) = server.sign_in_link.clone() {
            parts.push(
                small_button("Open the page")
                    .variant(ButtonVariant::Ghost)
                    .on_press(move |s: &mut Comet, tx: &mut Tx| {
                        if let Err(error) = tx.open_url(&link) {
                            s.toasts.error("Comet could not open the sign-in page".into(), Some(error.to_string()));
                        }
                    })
                    .build(k),
            );
        }
        let name = server.name.clone();
        parts.push(small_button("Cancel").variant(ButtonVariant::GhostMuted).on_press(move |s: &mut Comet| s.cancel_mcp_sign_in(&name)).build(k));
    } else {
        if server.signed_in {
            parts.push(small_button("Sign out").variant(ButtonVariant::GhostMuted).disabled(busy).on_press(named(|name| ClientMessage::McpServerSignOut { name })).build(k).group_opacity(0.0, 1.0));
        }
        match server.status.as_str() {
            // The count comes last, so it lines up on every row whatever comes before it.
            "connected" if !server.tools.is_empty() => {
                let open = s.settings.mcp.open.contains(&server.name);
                let name = server.name.clone();
                let count = if server.tools.len() == 1 { "1 tool".into() } else { format!("{} tools", server.tools.len()) };
                parts.push(row().gap(4.0).items_center().pr(4.0).on_press(move |s: &mut Comet| s.toggle_mcp_tools(&name)).child(faint(count, k).pr(0.0)).child(crate::icons::chevron(k, open)));
            }
            "needs-auth" => {
                let name = server.name.clone();
                parts.push(small_button("Sign in").variant(ButtonVariant::Contrast).disabled(busy).on_press(move |s: &mut Comet| s.start_mcp_sign_in(&name)).build(k));
            }
            "failed" => parts.push(small_button("Retry").variant(ButtonVariant::Ghost).disabled(busy).on_press(named(|name| ClientMessage::McpServerStart { name })).build(k)),
            "not-started" => {
                let name = server.name.clone();
                parts.push(small_button("List tools").variant(ButtonVariant::Ghost).disabled(busy).on_press(move |s: &mut Comet| s.start_mcp_server(&name)).build(k));
            }
            _ => {}
        }
    }
    let (name, enabled) = (server.name.clone(), server.enabled);
    let switch = Switch::new(enabled)
        .web()
        .label(format!("Use {name}"))
        .hide_label()
        .on_toggle(move |s: &mut Comet| s.run_mcp_job(ClientMessage::McpServerEnable { name: name.clone(), enabled: !enabled }))
        .build(k);
    let edited = server.clone();
    let edit = IconButton::new(&ic::EDIT)
        .variant(IconButtonVariant::GhostMuted)
        .label(format!("Edit {}", server.name))
        .help("Edit")
        .on_press(move |s: &mut Comet| s.open_mcp_form(Some(&edited)))
        .build(k)
        .group_opacity(0.0, 1.0);
    let remove = IconButton::new(&ic::TRASH)
        .variant(IconButtonVariant::GhostDanger)
        .label(format!("Remove {}", server.name))
        .help("Remove")
        .disabled(busy)
        .on_press(move |s: &mut Comet| s.ask(&about))
        .build(k)
        .group_opacity(0.0, 1.0);
    row()
        .key(format!("mcp-actions-{}", server.name))
        .gap(4.0)
        .items_center()
        .children(parts)
        .child(el().w(4.0))
        .child(switch)
        .child(row().gap(0.0).items_center().child(edit).child(remove))
}

fn faint(words: String, k: &Kit) -> El {
    text(words).font(crate::theme::text(12.0)).color(k.c.text_faint).pr(4.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn listing(name: &str) -> McpServerListing {
        McpServerListing {
            name: name.into(),
            form: McpServerForm::Url { url: "https://mcp.example.com/mcp".into(), headers: String::new() },
            target: "https://mcp.example.com/mcp".into(),
            enabled: true,
            status: "needs-auth".into(),
            tools: Vec::new(),
            error: None,
            signed_in: false,
            signing_in: false,
            sign_in_link: None,
        }
    }

    #[test]
    fn a_save_closes_the_form_only_when_the_core_took_it() {
        let mut s = Comet::default();
        s.open_settings("mcp");
        s.open_mcp_form(Some(&listing("linear")));
        s.settings.fields.insert(NAME.into(), TextEdit::new("comet"));
        s.save_mcp_server();
        assert!(s.settings.mcp.form.as_ref().is_some_and(|f| f.saving));
        s.receive(Event::Message(CoreMessage::McpServerSaved { error: Some("Comet keeps the name comet for its own tools.".into()) })).unwrap();
        let form = s.settings.mcp.form.as_ref().expect("the form stays open");
        assert!(!form.saving);
        assert_eq!(form.error.as_deref(), Some("Comet keeps the name comet for its own tools."));
        assert_eq!(s.settings.fields[NAME].text, "comet", "the typed name stays");
        s.save_mcp_server();
        s.receive(Event::Message(CoreMessage::McpServerSaved { error: None })).unwrap();
        assert!(s.settings.mcp.form.is_none());
        assert!(!s.settings.fields.contains_key(NAME));
    }

    #[test]
    fn a_server_change_runs_alone_and_ends_when_the_servers_come_back() {
        let mut s = Comet::default();
        s.open_settings("mcp");
        s.run_mcp_job(ClientMessage::McpServerRemove { name: "linear".into() });
        s.run_mcp_job(ClientMessage::McpServerSignIn { name: "github".into(), redirect_uri: None });
        assert!(matches!(s.settings.mcp.job, Some(ClientMessage::McpServerRemove { .. })), "the second change waits");
        s.take_mcp_servers(vec![listing("github")], None, None);
        assert!(s.settings.mcp.job.is_none());
    }

    #[test]
    fn editing_a_server_fills_the_form_with_its_kind_and_values() {
        let mut s = Comet::default();
        let mut server = listing("github");
        server.form = McpServerForm::Command { command: "npx -y server-github".into(), env: "TOKEN=1".into() };
        s.open_mcp_form(Some(&server));
        let form = s.settings.mcp.form.as_ref().unwrap();
        assert!(!form.url);
        assert_eq!(form.previous.as_deref(), Some("github"));
        assert_eq!(s.settings.fields[COMMAND].text, "npx -y server-github");
        assert_eq!(s.settings.fields[ENV].text, "TOKEN=1");
    }

    #[test]
    fn list_tools_starts_the_server_and_opens_its_row_until_it_goes_away() {
        let mut s = Comet::default();
        s.open_settings("mcp");
        s.start_mcp_server("github");
        assert!(matches!(&s.settings.mcp.job, Some(ClientMessage::McpServerStart { name }) if name == "github"));
        assert!(s.settings.mcp.open.contains("github"));
        s.toggle_mcp_tools("github");
        assert!(!s.settings.mcp.open.contains("github"));
        s.toggle_mcp_tools("github");
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(!s.settings.mcp.open.contains("github"), "a removed server leaves no open row");
    }

    #[test]
    fn sign_in_listens_on_loopback_and_sends_its_redirect() {
        let mut s = Comet::default();
        s.open_settings("mcp");
        s.sent();
        s.start_mcp_sign_in("linear");
        let redirect = s.settings.mcp.oauth["linear"].listener.redirect_uri.clone();
        let port = redirect.strip_prefix("http://127.0.0.1:").and_then(|rest| rest.strip_suffix("/callback")).expect("a loopback redirect");
        assert!(port.parse::<u16>().is_ok_and(|port| port > 0));
        assert_eq!(s.sent(), vec![serde_json::json!({ "type": "mcp.server.signIn", "name": "linear", "redirectUri": redirect })]);
        assert!(std::net::TcpStream::connect(format!("127.0.0.1:{port}")).is_ok(), "the listener is open");
    }

    #[test]
    fn a_second_sign_in_waits_for_the_running_change() {
        let mut s = Comet::default();
        s.run_mcp_job(ClientMessage::McpServerStart { name: "github".into() });
        s.start_mcp_sign_in("linear");
        assert!(s.settings.mcp.oauth.is_empty(), "no listener starts while a change runs");
    }

    #[test]
    fn cancel_drops_the_listener_and_tells_the_core() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        s.take_mcp_servers(vec![signing_in("linear")], None, None);
        s.sent();
        s.cancel_mcp_sign_in("linear");
        assert!(!s.settings.mcp.oauth.contains_key("linear"));
        assert_eq!(s.sent(), vec![serde_json::json!({ "type": "mcp.server.cancel", "name": "linear" })]);
    }

    #[test]
    fn the_listener_stays_while_the_core_signs_in_and_goes_once_it_stops() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        s.take_mcp_servers(vec![signing_in("linear")], None, None);
        let pending = &s.settings.mcp.oauth["linear"];
        assert!(pending.opened, "a link seen marks the page opened");
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(s.settings.mcp.oauth.is_empty());
    }

    #[test]
    fn a_sign_in_without_a_link_yet_leaves_the_page_unopened() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        let mut server = signing_in("linear");
        server.sign_in_link = None;
        s.take_mcp_servers(vec![server], None, None);
        assert!(!s.settings.mcp.oauth["linear"].opened);
    }

    #[test]
    fn a_listing_sent_before_the_core_took_the_sign_in_keeps_the_listener() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(s.settings.mcp.oauth.contains_key("linear"), "a stale idle listing keeps the listener");
        assert!(!s.settings.mcp.oauth["linear"].seen);
        s.take_mcp_servers(vec![signing_in("linear")], None, None);
        assert!(s.settings.mcp.oauth["linear"].seen);
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(!s.settings.mcp.oauth.contains_key("linear"), "an idle listing after signing in drops it");
    }

    #[test]
    fn two_stale_idle_listings_keep_the_listener_until_signing_in() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(s.settings.mcp.job.is_none());
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(s.settings.mcp.oauth.contains_key("linear"));
        assert!(!s.settings.mcp.oauth["linear"].seen);
        s.take_mcp_servers(vec![signing_in("linear")], None, None);
        assert!(s.settings.mcp.oauth["linear"].seen && s.settings.mcp.oauth["linear"].opened);
        s.take_mcp_servers(vec![listing("linear")], None, None);
        assert!(!s.settings.mcp.oauth.contains_key("linear"));
    }

    #[test]
    fn a_removed_server_or_an_ended_listener_drops_the_sign_in() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        s.take_mcp_servers(vec![listing("github")], None, None);
        assert!(!s.settings.mcp.oauth.contains_key("linear"), "a removed server drops it");
        s.start_mcp_sign_in("linear");
        s.settings.mcp.oauth["linear"].listener.cancel();
        s.take_mcp_servers(vec![signing_in("linear")], None, None);
        assert!(!s.settings.mcp.oauth.contains_key("linear"), "an ended listener drops it");
    }

    #[test]
    fn a_failed_server_has_a_retry_that_starts_it_once() {
        use crate::keyboard::tests::{sent, settle, window};
        let mut rt = window();
        let with = |name: &str, status: &str| McpServerListing { status: status.into(), ..listing(name) };
        rt.update(|s, _| {
            s.open_settings("mcp");
            s.take_mcp_servers(vec![with("github", "failed"), with("linear", "needs-auth"), with("notion", "pending"), with("sentry", "connected"), with("figma", "disabled")], None, None);
        });
        settle(&mut rt);
        let retries = |rt: &rune::Runtime<Comet>| rt.elements().into_iter().filter(|e| e.role == "button" && e.label.as_deref() == Some("Retry")).map(|e| e.rect).collect::<Vec<_>>();
        let shown = retries(&rt);
        assert_eq!(shown.len(), 1, "only the failed server has one");
        let [x, y, w, h] = shown[0];
        let row = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("mcp-github")).unwrap().rect;
        assert!(row[1] <= y && y + h <= row[1] + row[3], "it is in that server's row");
        for _ in 0..2 {
            rt.pointer_down(x + w / 2.0, y + h / 2.0);
            rt.pointer_up(x + w / 2.0, y + h / 2.0);
            settle(&mut rt);
        }
        assert_eq!(sent(&rt, "mcp.server.start"), [serde_json::json!({ "type": "mcp.server.start", "name": "github" })]);
        rt.update(|s, _| s.take_mcp_servers(vec![with("github", "connected")], None, None));
        settle(&mut rt);
        assert!(retries(&rt).is_empty());
    }

    fn signing_in(name: &str) -> McpServerListing {
        McpServerListing { signing_in: true, sign_in_link: Some("https://example.com/authorize".into()), ..listing(name) }
    }

    #[test]
    fn disconnect_early_error_and_failed_listing_drop_the_oauth_listener() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        assert!(s.settings.mcp.oauth.contains_key("linear"));
        s.settings.mcp.forget_asked();
        assert!(s.settings.mcp.oauth.is_empty());

        s.start_mcp_sign_in("linear");
        s.mcp_error("Comet could not sign in to linear");
        assert!(s.settings.mcp.oauth.is_empty());
        assert!(s.settings.mcp.job.is_none());

        s.start_mcp_sign_in("linear");
        let failed = McpServerListing { status: "failed".into(), ..listing("linear") };
        s.take_mcp_servers(vec![failed], None, None);
        assert!(s.settings.mcp.oauth.is_empty());
    }

    #[test]
    fn stale_listing_for_needs_auth_server_with_stored_credentials_keeps_oauth_listener() {
        let mut s = Comet::default();
        s.start_mcp_sign_in("linear");
        let stale = McpServerListing { signed_in: true, status: "needs-auth".into(), ..listing("linear") };
        s.take_mcp_servers(vec![stale], None, None);
        assert!(s.settings.mcp.oauth.contains_key("linear"));
        assert!(!s.settings.mcp.oauth["linear"].seen);

        let started = McpServerListing { signed_in: true, status: "needs-auth".into(), ..signing_in("linear") };
        s.take_mcp_servers(vec![started], None, None);
        assert!(s.settings.mcp.oauth["linear"].seen && s.settings.mcp.oauth["linear"].opened);

        let connected = McpServerListing { signed_in: true, status: "connected".into(), ..listing("linear") };
        s.take_mcp_servers(vec![connected], None, None);
        assert!(!s.settings.mcp.oauth.contains_key("linear"));
    }
}
