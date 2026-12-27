
use crate::protocol::{ClientMessage, CommandInfo, CommandProcess, CommandRun, CommandSource, FoundCommand};
use crate::shell::Comet;
use rune::{El, PointerPress, TextEdit, col, el, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement, TextInput, context_menu};
use rune_theme_opencode::icons as ic;
use std::collections::HashSet;

const DRAFT: &str = "command-draft";

enum Entry<'a> {
    Command(&'a CommandInfo),
    Group(&'a str, Vec<&'a CommandInfo>),
}

fn entries(commands: &[CommandInfo]) -> Vec<Entry<'_>> {
    let mut out: Vec<Entry> = Vec::new();
    for command in commands {
        match &command.group {
            None => out.push(Entry::Command(command)),
            Some(group) => match out.iter_mut().find(|e| matches!(e, Entry::Group(name, _) if name == group)) {
                Some(Entry::Group(_, members)) => members.push(command),
                _ => out.push(Entry::Group(group, vec![command])),
            },
        }
    }
    out
}

fn group_run(members: &[&CommandInfo]) -> CommandRun {
    let idle = |state: &str| CommandRun { state: state.into(), code: None };
    if members.iter().any(|m| m.run.state == "running") {
        return idle("running");
    }
    if let Some(failed) = members.iter().find(|m| m.run.state == "failed") {
        return failed.run.clone();
    }
    idle(if members.iter().all(|m| m.run.state == "exited") { "exited" } else { "idle" })
}

pub struct Draft {
    project: String,
    original: Vec<String>,
    saved_name: String,
    grouped: bool,
    name: TextEdit,
    processes: Vec<(Option<String>, TextEdit, TextEdit)>,
    importing: bool,
}

impl Draft {
    fn is_blank(&self) -> bool {
        self.processes.len() == 1 && self.processes[0].2.text.trim().is_empty()
    }

    fn add_process(&mut self, name: &str, command: &str) {
        if self.processes.len() == 1 && self.processes[0].1.text.trim().is_empty() {
            self.processes[0].1 = TextEdit::new(self.name.text.trim());
        }
        self.processes.push((None, TextEdit::new(name), TextEdit::new(command)));
        self.grouped = self.processes.len() > 1;
    }

    fn remove_process(&mut self, i: usize) {
        self.processes.remove(i);
        self.grouped = self.processes.len() > 1;
    }

    fn import(&mut self, found: &FoundCommand) {
        if !self.is_blank() {
            return self.add_process(&found.name, &found.command);
        }
        if self.name.text.trim().is_empty() {
            self.name = TextEdit::new(found.name.clone());
        }
        self.processes[0].2 = TextEdit::new(found.command.clone());
    }

    fn import_all(&mut self, source: &CommandSource) {
        if self.name.text.trim().is_empty() {
            self.name = TextEdit::new(source.name.clone());
        }
        if self.is_blank() {
            self.processes = source.commands.iter().map(|c| (None, TextEdit::new(c.name.clone()), TextEdit::new(c.command.clone()))).collect();
            self.grouped = self.processes.len() > 1;
        } else {
            for found in &source.commands {
                self.add_process(&found.name, &found.command);
            }
        }
    }

    fn ready(&self) -> bool {
        !self.name.text.trim().is_empty() && self.processes.iter().all(|(_, name, command)| !command.text.trim().is_empty() && (!self.grouped || !name.text.trim().is_empty()))
    }
}

#[derive(Default)]
pub struct CommandsCard {
    open_groups: HashSet<String>,
    menu: Option<(String, PointerPress)>,
    draft: Option<Draft>,
}

impl Comet {
    fn edit_commands(&mut self, project: &str, name: Option<&str>, members: &[CommandInfo]) {
        let processes = if members.is_empty() {
            vec![(None, TextEdit::new(""), TextEdit::new(""))]
        } else {
            members.iter().map(|m| (Some(m.id.clone()), TextEdit::new(m.name.clone()), TextEdit::new(m.command.clone()))).collect()
        };
        self.commands_card.draft = Some(Draft {
            project: project.to_owned(),
            original: members.iter().map(|m| m.id.clone()).collect(),
            saved_name: name.unwrap_or_default().to_owned(),
            grouped: members.len() > 1,
            name: TextEdit::new(name.unwrap_or("")),
            processes,
            importing: false,
        });
    }

    fn save_commands(&mut self) {
        let Some(draft) = self.commands_card.draft.take() else { return };
        let name = draft.name.text.trim().to_owned();
        let processes = draft
            .processes
            .iter()
            .map(|(id, process, command)| CommandProcess {
                id: id.clone(),
                name: if draft.grouped { process.text.trim().to_owned() } else { name.clone() },
                command: command.text.trim().to_owned(),
            })
            .collect();
        self.tell(ClientMessage::CommandsSave { project: draft.project, name, processes, replacing: draft.original });
    }

    fn delete_commands(&mut self, project: &str, ids: &[String]) {
        self.commands_card.draft = None;
        self.tell(ClientMessage::CommandsRemove { project: project.to_owned(), ids: ids.to_vec() });
    }

    fn show_command(&mut self, command: &CommandInfo) {
        let Some(tab) = self.workspace.active.clone() else { return };
        self.cards.close_chip();
        self.edit(|w| {
            w.settings_page = None;
            w.show_command(&tab, command);
        });
    }

    fn command_message(&self, project: &str, ids: Vec<String>, run: bool) {
        let project = project.to_owned();
        self.tell(if run { ClientMessage::CommandsRun { project, ids } } else { ClientMessage::CommandsStop { project, ids } });
    }
}

pub fn card(s: &Comet, project: &str, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let commands = s.projects.get(project)?.commands.as_ref()?;
    let rows: Vec<El> = entries(commands)
        .into_iter()
        .map(|entry| match entry {
            Entry::Command(command) => command_row(s, project, command, k, layer),
            Entry::Group(name, members) => group_row(s, project, name, &members, k, layer),
        })
        .collect();
    let dir = project.to_owned();
    let add = row()
        .key("add-command")
        .w_full()
        .gap(10.0)
        .items_center()
        .px(8.0)
        .py(7.0)
        .radius(8.0)
        .hover(k.c.bg_base)
        .role("button")
        .on_press(move |s: &mut Comet| s.edit_commands(&dir, None, &[]))
        .child(icon(&ic::PLUS, 15.0).color(k.c.text_faint))
        .child(text("Add command").font(crate::theme::text(13.0)).color(k.c.text_faint));
    editor(s, k, layer);
    // Its 1 point border takes room, as in CSS: Rune's does not, so the padding adds it.
    Some(col().key("commands-card").w_full().padding(7.0).radius(12.0).fill(k.c.layer_01).border(1.0, k.c.border_muted).children(rows).child(add))
}

fn run_dot(run: &CommandRun, k: &Kit) -> El {
    let label = match run.state.as_str() {
        "running" => "Running".to_owned(),
        "exited" => "Exited".to_owned(),
        "failed" => format!("Failed with exit code {}", run.code.unwrap_or(1)),
        _ => "Not running".to_owned(),
    };
    let dot = el().size(7.0, 7.0).radius(3.5);
    let dot = match run.state.as_str() {
        "running" => dot.fill(k.c.success.fg),
        "failed" => dot.fill(k.c.danger.fg),
        "exited" => dot.fill(k.c.text_faint),
        _ => dot.border(1.0, k.c.text_faint),
    };
    row().size(15.0, 15.0).center().label(label.clone()).help(label).child(dot)
}

fn run_button(name: &str, running: bool, project: &str, ids: Vec<String>, k: &Kit) -> El {
    let project = project.to_owned();
    IconButton::new(if running { &ic::STOP } else { &crate::icons::PLAY })
        .variant(IconButtonVariant::GhostMuted)
        .label(format!("{} {name}", if running { "Stop" } else { "Run" }))
        .on_press(move |s: &mut Comet| s.command_message(&project, ids.clone(), !running))
        .build(k)
}

fn delete_question(about: &str, project: &str, name: &str, ids: Vec<String>, k: &Kit) -> El {
    let words = if ids.len() > 1 { format!("Delete {name} and its {} commands?", ids.len()) } else { format!("Delete {name}?") };
    let project = project.to_owned();
    crate::confirm::question(about, words, "Delete", move |s| s.delete_commands(&project, &ids), k).w_full().min_w(0.0)
}

struct Target {
    project: String,
    name: String,
    members: Vec<CommandInfo>,
}

fn with_menu(s: &Comet, key: String, target: Target, content: El, k: &Kit, layer: &mut Vec<El>) -> El {
    let Target { project, name, members } = target;
    if s.asks(&key) {
        let ids = members.into_iter().map(|m| m.id).collect();
        return line(k).key(format!("{key}-asks")).child(delete_question(&key, &project, &name, ids, k));
    }
    let point = s.commands_card.menu.as_ref().filter(|(k, _)| *k == key).map(|(_, p)| *p);
    let menu_key = key.clone();
    let trigger = content.on_secondary_press(move |s: &mut Comet, point, _| s.commands_card.menu = Some((menu_key.clone(), point)));
    let asked = key.clone();
    context_menu(format!("{key}-menu"), trigger, point)
        .item(MenuItem::new("Edit…").on_select(move |s: &mut Comet| {
            s.commands_card.menu = None;
            s.edit_commands(&project, Some(&name), &members);
        }))
        .separator()
        .item(MenuItem::new("Delete").danger(true).on_select(move |s: &mut Comet| {
            s.commands_card.menu = None;
            s.ask(&asked);
        }))
        .on_close(|s: &mut Comet| s.commands_card.menu = None)
        .build(k, layer)
}

fn line(k: &Kit) -> El {
    row().w_full().gap(10.0).items_center().pl(8.0).pr(4.0).py(3.0).radius(8.0).hover(k.c.bg_base)
}

fn command_row(s: &Comet, project: &str, command: &CommandInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let shown = command.clone();
    let opener = row()
        .key(format!("command-{}-output", command.id))
        .grow(1.0)
        .min_w(0.0)
        .gap(10.0)
        .items_center()
        .role("button")
        .label(format!("Show the output of {}", command.name))
        .on_press(move |s: &mut Comet| s.show_command(&shown))
        .child(run_dot(&command.run, k))
        .child(text(command.name.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate());
    let content = line(k)
        .key(format!("command-{}", command.id))
        .child(opener)
        .child(run_button(&command.name, command.run.state == "running", project, vec![command.id.clone()], k));
    let target = Target { project: project.to_owned(), name: command.name.clone(), members: vec![command.clone()] };
    with_menu(s, format!("command-{}", command.id), target, content, k, layer)
}

fn group_row(s: &Comet, project: &str, name: &str, members: &[&CommandInfo], k: &Kit, layer: &mut Vec<El>) -> El {
    let open = s.commands_card.open_groups.contains(name);
    let ids: Vec<String> = members.iter().map(|m| m.id.clone()).collect();
    let running = members.iter().filter(|m| m.run.state == "running").count();
    let toggle = name.to_owned();
    let head = line(k)
        .key(format!("group-{name}"))
        .child(run_dot(&group_run(members), k))
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .items_center()
                .role("button")
                .expanded(open)
                .on_press(move |s: &mut Comet| {
                    if !s.commands_card.open_groups.remove(&toggle) {
                        s.commands_card.open_groups.insert(toggle.clone());
                    }
                })
                .child(text(name.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate())
                .child(text(members.len().to_string()).font(crate::theme::text(13.0)).color(k.c.text_faint))
                .child(crate::icons::chevron(k, open)),
        )
        .child(run_button(name, running > 0, project, ids, k));
    let owned: Vec<CommandInfo> = members.iter().map(|m| (*m).clone()).collect();
    let target = Target { project: project.to_owned(), name: name.to_owned(), members: owned };
    let head = with_menu(s, format!("group-{name}"), target, head, k, layer);
    let members = col().w_full().pl(7.0).border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base).children(members.iter().map(|m| command_row(s, project, m, k, layer)).collect::<Vec<_>>());
    let list = open.then(|| col().w_full().pl(15.0).child(members));
    col().w_full().child(head).children(list)
}

fn editor(s: &Comet, k: &Kit, layer: &mut Vec<El>) {
    let Some(draft) = &s.commands_card.draft else { return };
    let editing = !draft.original.is_empty();
    let title = match (editing, draft.grouped) {
        (true, true) => "Edit group",
        (true, false) => "Edit command",
        _ => "Add command",
    };
    let field = |label: &str, input: El| col().w_full().gap(6.0).child(text(label.to_owned()).font(crate::theme::medium(12.0)).color(k.c.text_muted)).child(input);
    let name = TextInput::new(&draft.name).placeholder("Dev server").width(None).on_edit(|s: &mut Comet| &mut s.commands_card.draft.as_mut().expect("the editor is open").name).build(k);
    let processes = draft.processes.iter().enumerate().map(|(i, (_, process, command))| {
        let process_name = draft.grouped.then(|| {
            TextInput::new(process).placeholder("Name").label("Process name").width(Some(140.0)).on_edit(move |s: &mut Comet| &mut s.commands_card.draft.as_mut().expect("the editor is open").processes[i].1).build(k)
        });
        let command = TextInput::new(command)
            .placeholder("bun run dev")
            .label("Command")
            .text_style(crate::theme::mono(12.0))
            .width(None)
            .on_edit(move |s: &mut Comet| &mut s.commands_card.draft.as_mut().expect("the editor is open").processes[i].2)
            .build(k)
            .grow(1.0);
        let remove = draft.grouped.then(|| {
            IconButton::new(&ic::XMARK_SMALL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Large)
                .label("Remove process")
                .on_press(move |s: &mut Comet| {
                    if let Some(d) = s.commands_card.draft.as_mut() {
                        d.remove_process(i);
                    }
                })
                .build(k)
        });
        row().key(format!("process-{i}")).w_full().gap(6.0).items_center().children(process_name).child(command).children(remove)
    });
    let add = crate::theme::button("Add process")
        .variant(ButtonVariant::Ghost)
        .icon(&ic::PLUS)
        .on_press(|s: &mut Comet| {
            if let Some(d) = s.commands_card.draft.as_mut() {
                d.add_process("", "");
            }
        })
        .build(k);
    let add = row().w_full().child(add);
    let ready = draft.ready();
    let mut menus = Vec::new();
    let import = (!editing).then(|| import_menu(s, &draft.project, draft.importing, k, &mut menus));
    let delete = editing.then(|| {
        crate::theme::button(if draft.grouped { "Delete group" } else { "Delete" })
            .variant(ButtonVariant::Danger)
            .on_press(|s: &mut Comet| s.ask(DRAFT))
            .build(k)
    });
    let actions = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .children(delete)
        .children(import)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.commands_card.draft = None).build(k))
        .child(crate::theme::button("Save").variant(ButtonVariant::Submit).disabled(!ready).on_press(|s: &mut Comet| s.save_commands()).build(k));
    let footer = if s.asks(DRAFT) { delete_question(DRAFT, &draft.project, &draft.saved_name, draft.original.clone(), k) } else { actions };
    let body = col()
        .w_full()
        .gap(12.0)
        .px(16.0)
        .pb(16.0)
        .child(field(if draft.grouped { "Group name" } else { "Name" }, name))
        .child(col().w_full().gap(6.0).child(text("Processes").font(crate::theme::medium(12.0)).color(k.c.text_muted)).children(processes.collect::<Vec<_>>()).child(add))
        .child(footer);
    Dialog::new("command-editor", title)
        .description("Runs in the background in the project's folder.")
        .open(true)
        .fit()
        // A press on the import menu, which draws outside the dialog, must not close it.
        .click_outside(!draft.importing)
        .on_close(|s: &mut Comet| s.commands_card.draft = None)
        .child(body)
        .build(k, layer);
    layer.extend(menus);
}

fn import_menu(s: &Comet, project: &str, open: bool, k: &Kit, layer: &mut Vec<El>) -> El {
    let dir = project.to_owned();
    let trigger = crate::theme::button("Import from…")
        .variant(ButtonVariant::Ghost)
        .on_press(move |s: &mut Comet| {
            let Some(d) = s.commands_card.draft.as_mut() else { return };
            d.importing = !d.importing;
            if d.importing {
                s.tell(ClientMessage::ProjectGet { project: dir.clone(), part: "commandSources".into() });
            }
        })
        .build(k);
    let close = |s: &mut Comet| {
        if let Some(d) = s.commands_card.draft.as_mut() {
            d.importing = false;
        }
    };
    let mut menu = Menu::new("command-import").trigger(trigger).open(open).placement(Placement::TopStart).min_width(360.0).on_close(close);
    match s.projects.get(project).and_then(|p| p.command_sources.as_ref()) {
        None => menu = menu.item(MenuItem::new("Looking…").disabled(true)),
        Some(sources) if sources.is_empty() => menu = menu.item(MenuItem::new("No Procfile, mise task or package.json script to import.").disabled(true)),
        Some(sources) => {
            for (i, source) in sources.iter().enumerate() {
                menu = menu.group_label(source.name.clone());
                if source.commands.len() > 1 {
                    let all = source.clone();
                    menu = menu.item(MenuItem::new("Import all as a group").on_select(move |s: &mut Comet| {
                        if let Some(d) = s.commands_card.draft.as_mut() {
                            d.import_all(&all);
                            d.importing = false;
                        }
                    }));
                }
                for found in &source.commands {
                    let found = found.clone();
                    menu = menu.item(MenuItem::new(found.name.clone()).description(found.command.clone()).on_select(move |s: &mut Comet| {
                        if let Some(d) = s.commands_card.draft.as_mut() {
                            d.import(&found);
                            d.importing = false;
                        }
                    }));
                }
                if i + 1 < sources.len() {
                    menu = menu.separator();
                }
            }
        }
    }
    menu.build(k, layer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(id: &str, group: Option<&str>, state: &str) -> CommandInfo {
        CommandInfo { id: id.into(), name: id.into(), command: "x".into(), group: group.map(Into::into), run: CommandRun { state: state.into(), code: None }, terminal: format!("command-{id}") }
    }

    #[test]
    fn a_run_leaves_the_pane_alone_and_a_tap_on_the_row_shows_the_output_until_the_command_goes() {
        use crate::keyboard::tests::{click, get, message, sent, window};
        let commands = |list: serde_json::Value| message(serde_json::json!({ "type": "project", "project": "/code/x", "part": "commands", "value": list }));
        let web = serde_json::json!({ "id": "c1", "terminal": "command-c1", "name": "web", "command": "bun run dev", "run": { "state": "idle" } });
        let mut rt = window();
        get(&mut rt, commands(serde_json::json!([web])));
        rt.update(|s, _| s.command_message("/code/x", vec!["c1".into()], true));
        let tab = |rt: &rune::Runtime<Comet>| rt.state.workspace.tab("t").unwrap().clone();
        assert_eq!((tab(&rt).panel_open, tab(&rt).terminals.len()), (None, 0), "running a command opens no pane");
        click(&mut rt, "command-c1-output");
        let shown = tab(&rt);
        assert_eq!((shown.panel_open, shown.panel_active.as_deref()), (Some(true), Some("command-c1")));
        assert_eq!(shown.terminals, [crate::protocol::TerminalInfo { id: "command-c1".into(), title: "web".into(), command: true }]);
        assert_eq!(sent(&rt, "terminal.open").last().map(|m| m["id"].clone()), Some(serde_json::json!("command-c1")));
        click(&mut rt, "space-chip");
        click(&mut rt, "command-c1-output");
        assert!(rt.find("space-chip-cards").is_none(), "the cards make way for the pane");
        assert_eq!(tab(&rt).terminals.len(), 1, "a second tap shows the same terminal");
        let renamed = serde_json::json!({ "id": "c1", "terminal": "command-c1", "name": "Web server", "command": "bun run dev", "run": { "state": "idle" } });
        get(&mut rt, commands(serde_json::json!([renamed])));
        assert_eq!(tab(&rt).terminals[0].title, "Web server");
        get(&mut rt, commands(serde_json::json!([])));
        assert!(tab(&rt).terminals.is_empty(), "a removed command takes its terminal with it");
    }

    #[test]
    fn a_command_s_terminal_ends_without_a_shell_and_the_terminal_key_still_opens_one() {
        use crate::keyboard::tests::{click, get, message, run, window};
        let mut rt = window();
        let web = serde_json::json!({ "id": "c1", "terminal": "command-c1", "name": "web", "command": "bun run dev", "run": { "state": "running" } });
        get(&mut rt, message(serde_json::json!({ "type": "project", "project": "/code/x", "part": "commands", "value": [web] })));
        click(&mut rt, "command-c1-output");
        get(&mut rt, message(serde_json::json!({ "type": "terminal.exit", "id": "command-c1", "code": 143, "killed": true, "stopped": true })));
        let shown: String = (0..40).filter_map(|row| rt.state.terminals.row_text("command-c1", row)).collect::<Vec<_>>().join("\n");
        assert!(shown.contains("[Stopped]"), "{shown}");
        assert!(!shown.contains("Press Return"), "{shown}");
        run(&mut rt, |s, tx| s.go_to_terminal(tx));
        let tab = rt.state.workspace.tab("t").unwrap();
        let shell = tab.terminals.iter().find(|t| !t.command).expect("a shell opens beside the command's terminal");
        assert_eq!(tab.panel_active.as_deref(), Some(shell.id.as_str()));
    }

    #[test]
    fn groups_take_their_first_member_s_place_and_run_together() {
        let commands = [command("a", None, "idle"), command("b", Some("Dev"), "exited"), command("c", None, "idle"), command("d", Some("Dev"), "running")];
        let rows = entries(&commands);
        assert!(matches!(&rows[1], Entry::Group("Dev", members) if members.len() == 2));
        assert_eq!(rows.len(), 3);
        let Entry::Group(_, members) = &rows[1] else { unreachable!() };
        assert_eq!(group_run(members).state, "running");
    }

    fn draft() -> Draft {
        Draft { project: "/code/x".into(), original: vec![], saved_name: String::new(), grouped: false, name: TextEdit::new(""), processes: vec![(None, TextEdit::new(""), TextEdit::new(""))], importing: false }
    }

    fn found(name: &str, command: &str) -> FoundCommand {
        FoundCommand { name: name.into(), command: command.into() }
    }

    #[test]
    fn a_second_process_makes_a_group_and_the_first_keeps_the_command_s_name() {
        let mut d = draft();
        d.name = TextEdit::new("Web");
        d.processes[0].2 = TextEdit::new("bun run dev");
        assert!(d.ready());
        d.add_process("", "");
        assert!(d.grouped);
        assert_eq!(d.processes[0].1.text, "Web");
        assert!(!d.ready(), "every process of a group needs a name and a command");
        d.processes[1].1 = TextEdit::new("Worker");
        d.processes[1].2 = TextEdit::new("bun run worker");
        assert!(d.ready());
        d.remove_process(1);
        assert!(!d.grouped);
    }

    #[test]
    fn an_import_fills_the_blank_process_and_import_all_makes_a_group_named_after_the_file() {
        let mut one = draft();
        one.import(&found("dev", "bun run dev"));
        assert_eq!((one.name.text.as_str(), one.processes.len(), one.processes[0].2.text.as_str()), ("dev", 1, "bun run dev"));
        one.import(&found("test", "bun test"));
        assert_eq!(one.processes.len(), 2, "a second import joins as another process");

        let mut all = draft();
        all.import_all(&CommandSource { name: "Procfile.dev".into(), commands: vec![found("web", "bun run dev"), found("worker", "bun run worker")] });
        let processes: Vec<(&str, &str)> = all.processes.iter().map(|(_, n, c)| (n.text.as_str(), c.text.as_str())).collect();
        assert_eq!((all.name.text.as_str(), all.grouped, processes), ("Procfile.dev", true, vec![("web", "bun run dev"), ("worker", "bun run worker")]));
        assert!(all.ready());
    }

    #[test]
    fn a_lone_process_saves_under_the_command_s_name() {
        let mut s = Comet::default();
        s.edit_commands("/code/x", None, &[]);
        let draft = s.commands_card.draft.as_mut().unwrap();
        draft.name = TextEdit::new("Tests");
        draft.processes[0].2 = TextEdit::new("bun test");
        s.save_commands();
        let sent = s.sent();
        assert_eq!(sent[0]["processes"], serde_json::json!([{ "name": "Tests", "command": "bun test" }]));
        assert_eq!(sent[0]["replacing"], serde_json::json!([]));
    }
}
