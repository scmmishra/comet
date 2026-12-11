mod link;
mod pty_frame;

use crate::protocol::{ClientMessage, CoreInfo, CoreMessage, CoreReady, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION};
use link::{HandshakeError, Inbox, Outbox};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const START_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_GRACE: Duration = Duration::from_secs(1);
const DEV_INSTANCE: &str = "native";

#[derive(Debug, PartialEq)]
pub struct Setup {
    pub bun: PathBuf,
    pub dir: PathBuf,
    pub instance: Option<&'static str>,
}

pub fn setup() -> Setup {
    let exe = std::env::current_exe().unwrap_or_default();
    setup_for(&exe, std::env::var_os("COMET_BUN"))
}

fn setup_for(exe: &Path, bun: Option<std::ffi::OsString>) -> Setup {
    let contents = exe.parent().filter(|dir| dir.ends_with("Contents/MacOS")).and_then(Path::parent);
    match contents {
        Some(contents) => {
            let resources = contents.join("Resources");
            Setup { bun: resources.join("bun"), dir: resources.join("core"), instance: None }
        }
        None => Setup { bun: bun.map_or_else(|| "bun".into(), PathBuf::from), dir: repo(), instance: Some(DEV_INSTANCE) },
    }
}

#[expect(clippy::large_enum_variant)]
#[derive(Debug)]
pub enum Event {
    Ready(CoreInfo),
    Incompatible(String),
    Message(CoreMessage),
    Batch(Vec<CoreMessage>),
    Failed(String),
    Reconnecting { reason: String, attempt: u32 },
}

enum RunOutcome {
    Incompatible(String),
    Failed(String),
    Disconnected(String),
}

#[derive(Default)]
struct ControlState {
    stopped: bool,
    retry_seq: u64,
}

type Control = (Mutex<ControlState>, Condvar);

fn reconnect_delay(attempt: u32) -> Duration {
    Duration::from_millis(match attempt {
        0 | 1 => 200,
        2 => 400,
        3 => 800,
        4 => 1500,
        _ => 3000,
    })
}

fn wait_retry(control: &Control, delay: Duration, seen_seq: u64) -> bool {
    let (state, woken) = control;
    let state = state.lock().unwrap();
    let (state, _) = woken.wait_timeout_while(state, delay, |s| !s.stopped && s.retry_seq == seen_seq).unwrap();
    !state.stopped
}

#[derive(Clone)]
pub struct Core {
    process: Arc<Mutex<Option<(Child, ChildStdin)>>>,
    control: Arc<Control>,
    outgoing: Outbox,
    queued: Arc<Mutex<Option<Inbox>>>,
    #[cfg(test)]
    home: Option<PathBuf>,
}

impl Default for Core {
    fn default() -> Self {
        let (outgoing, queued) = link::queue();
        Core {
            process: Arc::default(),
            control: Arc::default(),
            outgoing,
            queued: Arc::new(Mutex::new(Some(queued))),
            #[cfg(test)]
            home: None,
        }
    }
}

impl Core {
    pub fn send(&self, message: &ClientMessage) {
        let data = serde_json::to_string(message).expect("a client message encodes");
        self.outgoing.send(data);
    }

    pub fn send_terminal_input(&self, id: &str, data: &[u8]) {
        self.outgoing.send_binary(pty_frame::encode_input(id, data));
    }

    pub fn send_terminal_taken(&self, id: &str, bytes: u32) {
        self.outgoing.send_binary(pty_frame::encode_taken(id, bytes));
    }

    #[cfg(test)]
    pub fn sent(&self) -> Vec<serde_json::Value> {
        let queued = self.queued.lock().unwrap();
        queued
            .as_ref()
            .expect("the core never started")
            .take()
            .map(|outgoing| match outgoing {
                link::Outgoing::Text(data) => serde_json::from_str(&data).unwrap(),
                link::Outgoing::Binary(frame) => pty_frame::decode_client_for_test(&frame),
            })
            .collect()
    }

    pub fn start(&self, on_event: impl Fn(Event) + Send + 'static) {
        let core = self.clone();
        let Some(queued) = self.queued.lock().unwrap().take() else { return };
        let setup = setup();
        std::thread::Builder::new()
            .name("comet-core".into())
            .spawn(move || core.supervise(&setup, &queued, &on_event))
            .expect("the core thread starts");
    }

    fn command(&self, setup: &Setup) -> Command {
        #[allow(unused_mut)]
        let mut command = command(setup);
        #[cfg(test)]
        command.envs(self.home.as_ref().map(|home| ("COMET_HOME", home)));
        command
    }

    fn supervise(&self, setup: &Setup, queued: &Inbox, on_event: &dyn Fn(Event)) {
        let mut attempt = 0;
        loop {
            let reason = match connect_and_run(self.command(setup), &self.process, &self.control, queued, &mut attempt, on_event) {
                RunOutcome::Incompatible(reason) => return on_event(Event::Incompatible(reason)),
                RunOutcome::Failed(reason) => return on_event(Event::Failed(reason)),
                RunOutcome::Disconnected(reason) => reason,
            };
            let seen_seq = {
                let state = self.control.0.lock().unwrap();
                if state.stopped {
                    return;
                }
                state.retry_seq
            };
            // The app hears first, so the composer stops sending while the old core gets its grace to exit.
            attempt += 1;
            on_event(Event::Reconnecting { reason, attempt });
            self.end_process();
            drain_unsent(queued, on_event);
            if !wait_retry(&self.control, reconnect_delay(attempt), seen_seq) {
                return;
            }
        }
    }

    pub fn retry_now(&self) {
        self.control.0.lock().unwrap().retry_seq += 1;
        self.control.1.notify_all();
    }

    pub fn stop(&self) {
        self.control.0.lock().unwrap().stopped = true;
        self.control.1.notify_all();
        self.end_process();
    }

    fn end_process(&self) {
        let Some((child, stdin)) = self.process.lock().unwrap().take() else { return };
        end(child, stdin, STOP_GRACE);
    }

    pub fn stop_at_quit(&self) {
        if QUITTING.set(self.clone()).is_ok() {
            rune::fast_exit(stop_quitting);
        }
    }
}

static QUITTING: std::sync::OnceLock<Core> = std::sync::OnceLock::new();

fn stop_quitting() {
    if let Some(core) = QUITTING.get() {
        core.stop();
    }
}

fn end(mut child: Child, stdin: ChildStdin, grace: Duration) {
    drop(stdin);
    let pid = child.id() as libc::pid_t;
    let (exited, exit) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = child.wait();
        let _ = exited.send(());
    });
    if exit.recv_timeout(grace).is_ok() {
        return;
    }
    // SAFETY: kill takes no pointers. The waiting thread has not reaped the process, so its pid is still its own.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    let _ = exit.recv();
}

// What was queued for the lost connection would reach the new core out of context.
// A message the user sent goes back to its composer instead.
fn drain_unsent(queued: &Inbox, on_event: &dyn Fn(Event)) {
    for outgoing in queued.take() {
        let link::Outgoing::Text(data) = outgoing else { continue };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) else { continue };
        if value["type"] != "session.send" {
            continue;
        }
        let (Some(tab_id), Some(text)) = (value["tabId"].as_str(), value["text"].as_str()) else { continue };
        let images = serde_json::from_value(value["images"].clone()).unwrap_or_default();
        let new_worktree = value["newWorktree"].as_bool().unwrap_or(false);
        on_event(Event::Message(CoreMessage::SessionUnsent { tab_id: tab_id.into(), text: text.into(), images, new_worktree }));
    }
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn connect_and_run(mut command: Command, process: &Mutex<Option<(Child, ChildStdin)>>, control: &Control, queued: &Inbox, attempt: &mut u32, on_event: &dyn Fn(Event)) -> RunOutcome {
    let bun = command.get_program().to_string_lossy().into_owned();
    let mut child = match command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn() {
        Ok(child) => child,
        Err(e) => return RunOutcome::Failed(format!("Could not start the core with {bun}: {e}")),
    };
    let stdin = child.stdin.take().expect("stdin is piped");
    let stdout = child.stdout.take().expect("stdout is piped");
    {
        // A stop that came while the core spawned found no process to end, so this one ends here.
        let state = control.0.lock().unwrap();
        if state.stopped {
            drop(state);
            end(child, stdin, STOP_GRACE);
            return RunOutcome::Disconnected("The core stopped.".into());
        }
        *process.lock().unwrap() = Some((child, stdin));
    }

    let ready = match ready(stdout) {
        Ok(ready) => ready,
        Err(reason) => return RunOutcome::Disconnected(reason),
    };
    let mut socket = match link::connect(&ready) {
        Ok(socket) => socket,
        Err(e) => return RunOutcome::Disconnected(format!("Could not connect to the core: {e}")),
    };
    match link::handshake(&mut socket, env!("CARGO_PKG_VERSION"), MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, HANDSHAKE_TIMEOUT) {
        Ok(info) => {
            *attempt = 0;
            on_event(Event::Ready(info));
        }
        Err(HandshakeError::Incompatible(reason)) => return RunOutcome::Incompatible(reason),
        Err(HandshakeError::Transport(reason)) => return RunOutcome::Disconnected(format!("Could not connect to the core: {reason}")),
    }
    RunOutcome::Disconnected(link::run(socket, queued, &|mut batch| {
        if batch.len() == 1 {
            on_event(Event::Message(batch.pop().unwrap()));
        } else {
            on_event(Event::Batch(batch));
        }
    }))
}

fn command(setup: &Setup) -> Command {
    let mut command = Command::new(&setup.bun);
    command.arg("core/src/main.ts").current_dir(&setup.dir).env_remove("COMET_TOKEN").env_remove("COMET_INSTANCE");
    if let Some(instance) = setup.instance {
        command.env("COMET_INSTANCE", instance);
    }
    command
}

fn ready(stdout: impl Read + Send + 'static) -> Result<CoreReady, String> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let read = BufReader::new(stdout).read_line(&mut line);
        let _ = send.send(read.map(|_| line));
    });
    let line = match receive.recv_timeout(START_TIMEOUT) {
        Ok(Ok(line)) if !line.is_empty() => line,
        Ok(_) => return Err("The core exited before it started.".into()),
        Err(_) => return Err("The core did not start in time.".into()),
    };
    serde_json::from_str(&line).map_err(|_| "The core's first line is not where it listens.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ClientMessage, CoreMessage};
    use std::time::Instant;

    fn spawn_piped(program: &str, args: &[&str]) -> (Child, ChildStdin) {
        let mut child = Command::new(program).args(args).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        (child, stdin)
    }

    #[test]
    fn ending_a_process_returns_once_it_exits_and_kills_one_that_outlasts_its_grace() {
        let (child, stdin) = spawn_piped("cat", &[]);
        let started = Instant::now();
        end(child, stdin, Duration::from_secs(5));
        assert!(started.elapsed() < Duration::from_millis(500), "cat exits when its stdin closes: {:?}", started.elapsed());

        let (child, stdin) = spawn_piped("sleep", &["30"]);
        let pid = child.id() as libc::pid_t;
        let started = Instant::now();
        end(child, stdin, Duration::from_millis(100));
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(100) && took < Duration::from_secs(5), "sleep ignores its stdin, so it is killed: {took:?}");
        // SAFETY: kill takes no pointers. Signal 0 only asks whether the pid is in use.
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "the killed process is gone");
    }

    #[test]
    fn a_bundled_comet_runs_the_core_in_its_resources_and_one_from_the_repo_runs_its_own() {
        let bundled = setup_for(Path::new("/Applications/Comet.app/Contents/MacOS/Comet"), Some("/opt/bun".into()));
        let resources = Path::new("/Applications/Comet.app/Contents/Resources");
        assert_eq!(bundled, Setup { bun: resources.join("bun"), dir: resources.join("core"), instance: None }, "a bundle ignores COMET_BUN and serves ~/.comet");
        let dev = setup_for(Path::new("/code/comet/native/target/debug/comet"), None);
        assert_eq!(dev, Setup { bun: "bun".into(), dir: repo(), instance: Some(DEV_INSTANCE) });
        assert_eq!(setup_for(Path::new("/code/comet/native/target/debug/comet"), Some("/opt/bun".into())).bun, Path::new("/opt/bun"));
    }

    #[test]
    fn a_core_takes_no_token_or_instance_from_the_comet_whose_terminal_started_it() {
        let removed = |instance| {
            let command = command(&Setup { bun: "bun".into(), dir: repo(), instance });
            ["COMET_TOKEN", "COMET_INSTANCE"].map(|name| command.get_envs().find(|(key, _)| *key == name).map(|(_, value)| value.map(|v| v.to_string_lossy().into_owned())))
        };
        assert_eq!(removed(None), [Some(None), Some(None)], "the installed Comet keeps ~/.comet");
        assert_eq!(removed(Some(DEV_INSTANCE)), [Some(None), Some(Some(DEV_INSTANCE.into()))]);
    }

    fn seeded_home(test: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!("comet-native-{test}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let project = home.join("project");
        std::fs::create_dir_all(home.join(DEV_INSTANCE)).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let tab = |id: &str, title: &str| serde_json::json!({ "id": id, "title": title, "project": project, "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" });
        let window = serde_json::json!({ "tabs": [tab("a", "First"), tab("b", "Second")], "active": "b", "threads": {}, "recent": [], "keyed": {}, "layouts": {}, "closed": [] });
        std::fs::write(home.join(DEV_INSTANCE).join("window.json"), window.to_string()).unwrap();
        home
    }

    fn messages_of(event: Event) -> Result<(bool, Vec<CoreMessage>), String> {
        match event {
            Event::Ready(_) => Ok((true, Vec::new())),
            Event::Incompatible(reason) => Err(reason),
            Event::Message(message) => Ok((false, vec![message])),
            Event::Batch(messages) => Ok((false, messages)),
            Event::Failed(reason) => Err(reason),
            Event::Reconnecting { reason, .. } => Err(reason),
        }
    }

    #[test]
    fn a_dropped_connection_returns_each_unsent_message_to_its_composer_and_drops_the_rest() {
        use crate::protocol::ImageAttachment;
        let (outbox, inbox) = link::queue();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        let send = ClientMessage::SessionSend { tab_id: "t".into(), text: "Add tests".into(), images: vec![image.clone()], follow_up: None, new_worktree: true };
        outbox.send(serde_json::to_string(&send).unwrap());
        outbox.send(serde_json::to_string(&ClientMessage::AgentsGet).unwrap());
        outbox.send_binary(vec![1, 2, 3]);
        let events = Mutex::new(Vec::new());
        drain_unsent(&inbox, &|event| events.lock().unwrap().push(event));
        let events = events.into_inner().unwrap();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], Event::Message(CoreMessage::SessionUnsent { tab_id, text, images, new_worktree: true }) if tab_id == "t" && text == "Add tests" && images == &vec![image.clone()]));
        assert_eq!(inbox.take().count(), 0, "nothing stale is left for the next core");
    }

    #[test]
    fn a_reconnect_waits_longer_after_each_failed_attempt_up_to_three_seconds() {
        let schedule = [1, 2, 3, 4, 5, 20].map(|attempt| reconnect_delay(attempt).as_millis());
        assert_eq!(schedule, [200, 400, 800, 1500, 3000, 3000]);
    }

    #[test]
    fn a_retry_ends_the_wait_at_once_and_a_stop_ends_it_for_good() {
        let core = Core::default();
        let seen = core.control.0.lock().unwrap().retry_seq;
        let waiting = core.clone();
        let started = Instant::now();
        let waited = std::thread::spawn(move || wait_retry(&waiting.control, Duration::from_secs(30), seen));
        std::thread::sleep(Duration::from_millis(50));
        core.retry_now();
        assert!(waited.join().unwrap(), "a retry goes on to connect");
        assert!(started.elapsed() < Duration::from_secs(5), "it took {:?}", started.elapsed());

        let seen = core.control.0.lock().unwrap().retry_seq;
        assert!(wait_retry(&core.control, Duration::from_millis(20), seen), "the delay passing goes on to connect");

        let waiting = core.clone();
        let started = Instant::now();
        let waited = std::thread::spawn(move || wait_retry(&waiting.control, Duration::from_secs(30), seen));
        std::thread::sleep(Duration::from_millis(50));
        core.stop();
        assert!(!waited.join().unwrap(), "a stop ends the loop");
        assert!(started.elapsed() < Duration::from_secs(5), "it took {:?}", started.elapsed());
        assert!(!wait_retry(&core.control, Duration::from_secs(30), seen), "a stopped core does not wait");
    }

    #[test]
    #[ignore]
    fn a_real_turn_streams_its_answer_and_ends() {
        let home = seeded_home("real-turn");
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        core.send(&ClientMessage::SessionSend { tab_id: "a".into(), text: "Reply with the single word: pong".into(), images: vec![], follow_up: None, new_worktree: false });
        let deadline = Instant::now() + Duration::from_secs(120);
        let (mut busy_seen, mut text, mut rows, mut done) = (false, String::new(), 0, false);
        while !done {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the turn ends in time");
            for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                match message {
                    CoreMessage::SessionRows { tab_id, .. } | CoreMessage::SessionRowsPatch { tab_id, .. } if tab_id == "a" => rows += 1,
                    CoreMessage::SessionEvent { tab_id, event } if tab_id == "a" => match event {
                        crate::protocol::ThreadEvent::Status { busy: true } => busy_seen = true,
                        crate::protocol::ThreadEvent::Status { busy: false } if busy_seen => {
                            done = true;
                            break;
                        }
                        crate::protocol::ThreadEvent::Item { item: crate::protocol::ThreadItem::Text { text: t, .. } } => text = t,
                        crate::protocol::ThreadEvent::TextDelta { delta, .. } => text.push_str(&delta),
                        _ => {}
                    },
                    _ => {}
                }
            }
        }
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert!(text.to_lowercase().contains("pong"), "the answer: {text:?}");
        assert!(rows > 0, "rows follow the turn");
    }

    #[test]
    fn a_terminal_runs_a_shell_in_the_core_and_its_output_fills_the_screen() {
        let home = seeded_home("terminal");
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let project = home.join("project").to_string_lossy().into_owned();
        let tab: crate::protocol::TabInfo = serde_json::from_value(serde_json::json!({ "id": "a", "title": "First", "project": project, "terminals": [{ "id": "term", "title": "Terminal" }], "agent": "claude", "model": "default", "permissionMode": "auto" })).unwrap();
        core.send(&ClientMessage::TabsSave { tabs: vec![tab], active: Some("a".into()) });
        core.send(&ClientMessage::TerminalOpen { id: "term".into(), cols: 60, rows: 10 });
        core.send_terminal_input("term", b"echo comet-$((40+2))\r");
        let mut screen = crate::terminal::Screen::new(crate::terminal::Size { cols: 60, rows: 10 });
        let deadline = Instant::now() + Duration::from_secs(20);
        let shown = loop {
            let shown = screen.shown().rows.iter().any(|r| r.text.contains("comet-42"));
            if shown || Instant::now() > deadline {
                break shown;
            }
            if let Ok(event) = receive.recv_timeout(Duration::from_millis(200)) {
                for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                    match message {
                        CoreMessage::TerminalBytes { id, data } if id == "term" => drop(screen.feed(&data)),
                        _ => {}
                    }
                }
            }
        };
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert!(shown, "the shell's answer shows: {:?}", screen.shown().rows.iter().map(|r| r.text.trim_end()).collect::<Vec<_>>());
    }

    #[test]
    fn a_plugin_s_setup_lays_out_its_sidebar_and_sends_its_nodes() {
        let home = seeded_home("plugin");
        let plugins = home.join("plugins").join("support");
        std::fs::create_dir_all(&plugins).unwrap();
        std::fs::copy(repo().join("examples/plugins/support/index.tsx"), plugins.join("index.tsx")).unwrap();
        std::fs::write(home.join("plugins.json"), r#"{ "everywhere": ["support"] }"#).unwrap();
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        core.send(&ClientMessage::SetupOpen { tab_id: "a".into(), setup: "support.support".into() });
        let deadline = Instant::now() + Duration::from_secs(30);
        let (mut sidebar, mut nodes) = (None, 0);
        while (sidebar.is_none() || nodes == 0) && Instant::now() < deadline {
            if let Ok(event) = receive.recv_timeout(Duration::from_millis(200)) {
                for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                    match message {
                        CoreMessage::Layout { tab_id, layout } if tab_id == "a" => sidebar = layout.sidebar,
                        CoreMessage::PluginOps { plugin, ops, .. } if plugin == "support" => nodes += ops.len(),
                        _ => {}
                    }
                }
            }
        }
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(sidebar.map(|s| s.id).as_deref(), Some("support.inbox"));
        assert!(nodes > 0, "the sidebar's nodes arrive");
    }

    #[test]
    fn a_settings_change_comes_back_from_the_core_as_settings() {
        let home = seeded_home("settings-update");
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let project = home.join("project").to_string_lossy().into_owned();
        core.send(&ClientMessage::SettingsUpdate { change: serde_json::json!({ "project": { "dir": project, "settings": { "name": "Web", "color": "blue" } }, "appearance": { "uiFont": "Inter" } }) });
        let deadline = Instant::now() + START_TIMEOUT;
        let settings = 'outer: loop {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the core sends the new settings in time");
            for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                match message {
                    CoreMessage::Settings { settings } if settings.projects.contains_key(&project) => break 'outer settings,
                    CoreMessage::Error { message, detail, .. } => panic!("{message}: {detail:?}"),
                    _ => {}
                }
            }
        };
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(settings.projects[&project].name.as_deref(), Some("Web"));
        assert_eq!(settings.projects[&project].color.as_deref(), Some("blue"));
        assert_eq!(settings.appearance.ui_font, "Inter");
    }

    #[test]
    fn a_tab_moves_through_a_real_core_and_an_older_save_does_not_move_it_back() {
        let home = seeded_home("tab-move");
        let other = home.join("other");
        std::fs::create_dir_all(&other).unwrap();
        let other = other.to_string_lossy().into_owned();
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let deadline = Instant::now() + START_TIMEOUT;
        let next = |wanted: &dyn Fn(CoreMessage) -> Option<Vec<crate::protocol::TabInfo>>| 'wait: loop {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the core answers in time");
            for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                if let Some(tabs) = wanted(message) {
                    break 'wait tabs;
                }
            }
        };
        let older = next(&|m| match m { CoreMessage::Tabs { tabs, .. } => Some(tabs), _ => None });
        core.send(&ClientMessage::TabMove { tab_id: "a".into(), project: other.clone() });
        next(&|m| match m { CoreMessage::TabMoved { tab_id, project } => { assert_eq!((tab_id.as_str(), &project), ("a", &other)); Some(vec![]) }, _ => None });
        core.send(&ClientMessage::TabsSave { tabs: older, active: Some("a".into()) });
        let file = home.join(DEV_INSTANCE).join("window.json");
        let window = loop {
            let window: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            if window["active"] == "a" || Instant::now() > deadline {
                break window;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(window["active"], "a", "the save arrived");
        assert_eq!(window["tabs"][0]["project"], other.as_str());
    }

    #[test]
    fn a_real_core_sends_the_saved_tabs() {
        let home = seeded_home("saved-tabs");
        let core = Core { home: Some(home.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let deadline = Instant::now() + START_TIMEOUT;
        let mut ready = false;
        let tabs = 'outer: loop {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the core sends its tabs in time");
            let (is_ready, messages) = messages_of(event).unwrap_or_else(|reason| panic!("{reason}"));
            ready |= is_ready;
            for message in messages {
                if let CoreMessage::Tabs { tabs, active } = message {
                    break 'outer (tabs, active);
                }
            }
        };
        assert!(ready, "Ready comes before any message");
        assert_eq!(tabs.0.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(), ["First", "Second"]);
        assert_eq!(tabs.1.as_deref(), Some("b"));

        let mut reversed = tabs.0;
        reversed.reverse();
        core.send(&ClientMessage::TabsSave { tabs: reversed, active: Some("a".into()) });
        let file = home.join(DEV_INSTANCE).join("window.json");
        let saved = |deadline: Instant| loop {
            let window: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            if window["active"] == "a" || Instant::now() > deadline {
                break window;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let window = saved(Instant::now() + Duration::from_secs(2));
        core.stop();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(window["active"], "a");
        assert_eq!(window["tabs"][0]["id"], "b");
    }
}
