mod link;
mod pty_frame;

use crate::protocol::{ClientMessage, CoreInfo, CoreMessage, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION};
use link::{HandshakeError, Inbox, Outbox};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tungstenite::WebSocket;

const START_TIMEOUT: Duration = Duration::from_secs(10);
const START_POLL: Duration = Duration::from_millis(50);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
// `scripts/stage-core.sh` compiles the core the app carries.
const COMPILED_CORE: &[&str] = &["--aot-program-file", "main.aot"];
const SOURCE_CORE: &[&str] = &["core/src/main.ts"];
const DEV_INSTANCE: &str = "native";
const SOCKET_FILE: &str = "core.sock";
const RUN_FOLDER: &str = "run";
const LOG_FILE: &str = "core.log";
const LAUNCH_AGENT_LABEL: &str = "app.comet.core";

#[derive(Debug, PartialEq)]
pub struct Setup {
    pub bun: PathBuf,
    pub dir: PathBuf,
    /// What Bun takes to run the core from `dir`.
    pub args: &'static [&'static str],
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
            Setup { bun: resources.join("bun"), dir: resources.join("core"), args: COMPILED_CORE, instance: None }
        }
        None => Setup { bun: bun.map_or_else(|| "bun".into(), PathBuf::from), dir: repo(), args: SOURCE_CORE, instance: Some(DEV_INSTANCE) },
    }
}

pub fn target_socket(setup: &Setup, home_override: Option<&Path>, socket_override: Option<&Path>) -> (PathBuf, bool) {
    if let Some(socket) = socket_override {
        return (socket.to_owned(), true);
    }
    let base = match (home_override, setup.instance) {
        (Some(home), Some(instance)) => home.join(instance),
        (Some(home), None) => home.to_owned(),
        (None, _) => crate::instance::home(),
    };
    (base.join(RUN_FOLDER).join(SOCKET_FILE), false)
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
    Stopped,
}

enum RunOutcome {
    Incompatible(String),
    Failed(String),
    Stopped,
    Disconnected(String),
}

#[derive(Default)]
struct ControlState {
    stopped: bool,
    // The core stopped or did not start, so the app waits for the user to start it.
    paused: bool,
    // The user asked the core to stop once idle, so its exit pauses the app instead of starting another.
    stop_when_idle: bool,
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
    let (state, _) = woken.wait_timeout_while(state, delay, |s| !s.stopped && !s.paused && s.retry_seq == seen_seq).unwrap();
    !state.stopped
}

#[derive(Clone)]
pub struct Core {
    control: Arc<Control>,
    outgoing: Outbox,
    queued: Arc<Mutex<Option<Inbox>>>,
    #[cfg(test)]
    home: Option<PathBuf>,
    #[cfg(test)]
    socket: Option<PathBuf>,
    #[cfg(test)]
    external: bool,
}

impl Default for Core {
    fn default() -> Self {
        let (outgoing, queued) = link::queue();
        Core {
            control: Arc::default(),
            outgoing,
            queued: Arc::new(Mutex::new(Some(queued))),
            #[cfg(test)]
            home: None,
            #[cfg(test)]
            socket: None,
            #[cfg(test)]
            external: false,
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

    fn home_override(&self) -> Option<PathBuf> {
        #[cfg(test)]
        return self.home.clone();
        #[cfg(not(test))]
        None
    }

    fn socket_target(&self, setup: &Setup, home: Option<&Path>) -> (PathBuf, bool) {
        #[cfg(test)]
        if let Some(socket) = &self.socket {
            return (socket.clone(), self.external);
        }
        let env_socket = std::env::var_os("COMET_SOCKET").map(PathBuf::from);
        target_socket(setup, home, env_socket.as_deref())
    }

    fn supervise(&self, setup: &Setup, queued: &Inbox, on_event: &dyn Fn(Event)) {
        let home = self.home_override();
        let (socket, external) = self.socket_target(setup, home.as_deref());
        let mut attempt = 0;
        let mut why_paused = Event::Stopped;
        loop {
            {
                let (state, woken) = &*self.control;
                let mut state = state.lock().unwrap();
                if state.stopped {
                    return;
                }
                if state.paused {
                    drop(state);
                    on_event(std::mem::replace(&mut why_paused, Event::Stopped));
                    state = woken.wait_while(self.control.0.lock().unwrap(), |s| s.paused && !s.stopped).unwrap();
                    if state.stopped {
                        return;
                    }
                    attempt = 0;
                }
            }
            let outcome = connect_and_run(setup, (&home.as_deref(), &socket, external), queued, &self.control, &mut attempt, on_event);
            let mut state = self.control.0.lock().unwrap();
            let reason = match outcome {
                RunOutcome::Disconnected(reason) if !state.paused && !state.stop_when_idle => reason,
                ended => {
                    state.paused = true;
                    state.stop_when_idle = false;
                    drop(state);
                    why_paused = match ended {
                        RunOutcome::Incompatible(reason) => Event::Incompatible(reason),
                        RunOutcome::Failed(reason) => Event::Failed(reason),
                        RunOutcome::Stopped | RunOutcome::Disconnected(_) => Event::Stopped,
                    };
                    drain_unsent(queued, on_event);
                    continue;
                }
            };
            let seen_seq = state.retry_seq;
            drop(state);
            attempt += 1;
            on_event(Event::Reconnecting { reason, attempt });
            drain_unsent(queued, on_event);
            if !wait_retry(&self.control, reconnect_delay(attempt), seen_seq) {
                return;
            }
        }
    }

    pub fn request_stop(&self, when_idle: bool) {
        {
            let mut state = self.control.0.lock().unwrap();
            if when_idle {
                state.stop_when_idle = true;
            } else {
                state.paused = true;
                state.stop_when_idle = false;
            }
        }
        self.control.1.notify_all();
        self.send(&ClientMessage::CoreStop { when_idle, restart: false });
    }

    pub fn start_again(&self) {
        let mut state = self.control.0.lock().unwrap();
        state.paused = false;
        state.stop_when_idle = false;
        state.retry_seq += 1;
        drop(state);
        self.control.1.notify_all();
    }

    pub fn retry_now(&self) {
        self.control.0.lock().unwrap().retry_seq += 1;
        self.control.1.notify_all();
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn stop(&self) {
        self.control.0.lock().unwrap().stopped = true;
        self.control.1.notify_all();
    }

    #[cfg(test)]
    pub fn stop_and_shutdown(&self) {
        self.send(&ClientMessage::CoreStop { when_idle: false, restart: false });
        self.stop();
        let Some(socket) = &self.socket else { return };
        let deadline = Instant::now() + Duration::from_secs(2);
        while socket.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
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

enum ConnectError {
    Spawn(String),
    Connect(String),
    Stopped,
}

enum CoreStarter {
    Launchd(String),
    Child { child: std::process::Child, log_path: PathBuf },
}

#[cfg(test)]
fn connect_or_spawn(setup: &Setup, home_override: Option<&Path>, socket: &Path, external: bool) -> Result<WebSocket<UnixStream>, ConnectError> {
    connect_or_spawn_within(setup, home_override, socket, external, None, START_TIMEOUT)
}

fn connect_or_spawn_within(setup: &Setup, home_override: Option<&Path>, socket: &Path, external: bool, control: Option<&Control>, timeout: Duration) -> Result<WebSocket<UnixStream>, ConnectError> {
    let first = match link::connect_unix(socket) {
        Ok(ws) => return Ok(ws),
        Err(e) => e,
    };
    if external {
        return Err(ConnectError::Connect(format!("Could not connect to the core at {}: {first}", socket.display())));
    }
    let starter = match launch_agent_plist(setup, socket, external).and_then(|plist| start_via_launchd(&plist)) {
        Some(target) => CoreStarter::Launchd(target),
        None => {
            let (child, log_path) = spawn_detached(setup, home_override, socket)?;
            CoreStarter::Child { child, log_path }
        }
    };
    wait_for_started(starter, socket, control, timeout, &stop_launchd_job)
}

fn wait_for_started(mut starter: CoreStarter, socket: &Path, control: Option<&Control>, timeout: Duration, bootout: &dyn Fn(&str)) -> Result<WebSocket<UnixStream>, ConnectError> {
    let deadline = Instant::now() + timeout;
    loop {
        std::thread::sleep(START_POLL);
        let (stopped, paused) = control.map_or((false, false), |(state, _)| {
            let s = state.lock().unwrap();
            (s.stopped, s.paused)
        });
        match &starter {
            CoreStarter::Child { .. } if stopped || paused => {
                if let CoreStarter::Child { child, .. } = starter {
                    terminate_spawned(child);
                }
                return Err(ConnectError::Stopped);
            }
            CoreStarter::Launchd(_) if stopped => return Err(ConnectError::Stopped),
            _ => {}
        }
        let e = match link::connect_unix(socket) {
            Ok(ws) => {
                if paused {
                    stop_connected_core(ws);
                    return Err(ConnectError::Stopped);
                }
                if let CoreStarter::Child { child, .. } = starter {
                    reap(child);
                }
                return Ok(ws);
            }
            Err(e) => e,
        };
        if let CoreStarter::Child { child, log_path } = &mut starter
            && let Ok(Some(status)) = child.try_wait()
        {
            // A core that lost the socket to one already starting exits at once, so the socket may serve now.
            if let Ok(ws) = link::connect_unix(socket) {
                return Ok(ws);
            }
            return Err(ConnectError::Spawn(format!("The core exited before it started ({status}). Its log is {}.", log_path.display())));
        }
        if Instant::now() >= deadline {
            return match starter {
                CoreStarter::Child { child, log_path } => {
                    terminate_spawned(child);
                    Err(ConnectError::Spawn(format!("The core did not start in time: {e}. Its log is {}.", log_path.display())))
                }
                CoreStarter::Launchd(target) if paused => {
                    bootout(&target);
                    Err(ConnectError::Stopped)
                }
                CoreStarter::Launchd(_) => Err(ConnectError::Connect(format!("The core did not start in time: {e}"))),
            };
        }
    }
}

fn stop_launchd_job(target: &str) {
    let _ = Command::new("/bin/launchctl").args(["bootout", target]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

fn stop_connected_core(mut socket: WebSocket<UnixStream>) {
    if link::handshake(&mut socket, env!("CARGO_PKG_VERSION"), MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, HANDSHAKE_TIMEOUT).is_ok() {
        let data = serde_json::to_string(&ClientMessage::CoreStop { when_idle: false, restart: false }).expect("a client message encodes");
        let _ = socket.send(tungstenite::Message::text(data));
        let _ = socket.flush();
    }
    let _ = socket.close(None);
}

fn terminate_spawned(mut child: std::process::Child) {
    let pid = child.id() as libc::pid_t;
    // SAFETY: `command()` puts the child in its own process group (`process_group(0)`), so `-pid` targets only that group.
    if unsafe { libc::kill(-pid, libc::SIGTERM) } != 0 {
        // SAFETY: `pid` is a child we spawned and have not reaped yet.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    let deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < deadline {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    // SAFETY: `pid` is still unreaped, so its group id belongs to this child.
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    let _ = child.kill();
    let _ = child.wait();
}

// The core outlives the app. This thread only reaps it if it exits while the app runs.
fn reap(mut child: std::process::Child) {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

fn spawn_detached(setup: &Setup, home_override: Option<&Path>, socket: &Path) -> Result<(std::process::Child, PathBuf), ConnectError> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let run_dir = socket.parent().unwrap_or(Path::new("."));
    let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(run_dir);
    let mut command = command(setup, home_override, socket);
    let log_path = run_dir.join(LOG_FILE);
    let log = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&log_path);
    let (out, err) = match log.and_then(|log| Ok((log.try_clone()?, log))) {
        Ok((out, err)) => (Stdio::from(out), Stdio::from(err)),
        Err(_) => (Stdio::null(), Stdio::null()),
    };
    let child = command.stdin(Stdio::null()).stdout(out).stderr(err).spawn().map_err(|e| ConnectError::Spawn(format!("Could not start the core with {}: {e}", setup.bun.display())))?;
    Ok((child, log_path))
}

// The installed core runs under launchd once its LaunchAgent is installed, so launchd must start it.
// A core the app spawned itself would hold the socket and make launchd's copy exit.
fn launch_agent_plist(setup: &Setup, socket: &Path, external: bool) -> Option<PathBuf> {
    launch_agent_plist_in(setup, socket, external, std::env::var_os("HOME").map(PathBuf::from).as_deref())
}

fn launch_agent_plist_in(setup: &Setup, socket: &Path, external: bool, user_home: Option<&Path>) -> Option<PathBuf> {
    if external || setup.instance.is_some() {
        return None;
    }
    let home = user_home?;
    // The LaunchAgent serves only this socket. A core for another COMET_HOME must be spawned.
    if socket != home.join(".comet").join(RUN_FOLDER).join(SOCKET_FILE) {
        return None;
    }
    let plist = home.join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist"));
    plist.is_file().then_some(plist)
}

fn start_via_launchd(plist: &Path) -> Option<String> {
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{LAUNCH_AGENT_LABEL}");
    let launchctl = |args: &[&std::ffi::OsStr]| Command::new("/bin/launchctl").args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|status| status.success());
    // kickstart fails when the agent is not loaded, as after a logout or `launchctl bootout`.
    let started = launchctl(&["kickstart".as_ref(), target.as_ref()]) || launchctl(&["bootstrap".as_ref(), domain.as_ref(), plist.as_os_str()]);
    started.then_some(target)
}

fn connect_and_run(setup: &Setup, (home_override, socket, external): (&Option<&Path>, &Path, bool), queued: &Inbox, control: &Control, attempt: &mut u32, on_event: &dyn Fn(Event)) -> RunOutcome {
    let mut socket = match connect_or_spawn_within(setup, *home_override, socket, external, Some(control), START_TIMEOUT) {
        Ok(socket) => socket,
        Err(ConnectError::Spawn(reason)) => return RunOutcome::Failed(reason),
        Err(ConnectError::Connect(reason)) => return RunOutcome::Disconnected(reason),
        Err(ConnectError::Stopped) => return RunOutcome::Stopped,
    };
    match link::handshake(&mut socket, env!("CARGO_PKG_VERSION"), MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, HANDSHAKE_TIMEOUT) {
        Ok(info) => {
            *attempt = 0;
            on_event(Event::Ready(info));
        }
        Err(HandshakeError::Incompatible(reason)) => return RunOutcome::Incompatible(reason),
        Err(HandshakeError::Transport(reason)) => return RunOutcome::Disconnected(format!("Could not connect to the core: {reason}")),
    }
    match link::run(socket, queued, &|mut batch| {
        if batch.len() == 1 {
            on_event(Event::Message(batch.pop().unwrap()));
        } else {
            on_event(Event::Batch(batch));
        }
    }) {
        link::LinkEnd::Stopped => RunOutcome::Stopped,
        link::LinkEnd::Disconnected(reason) => RunOutcome::Disconnected(reason),
    }
}

fn command(setup: &Setup, home_override: Option<&Path>, socket: &Path) -> Command {
    use std::os::unix::process::CommandExt;
    let mut command = Command::new(&setup.bun);
    command.args(setup.args).current_dir(&setup.dir).arg("--socket").arg(socket).env_remove("COMET_TOKEN").env_remove("COMET_INSTANCE").env_remove("COMET_SOCKET");
    if let Some(instance) = setup.instance {
        command.env("COMET_INSTANCE", instance);
    }
    if let Some(home) = home_override {
        command.env("COMET_HOME", home);
    }
    // A Ctrl-C in the terminal that ran the app signals its whole process group. The core must outlive it.
    command.process_group(0);
    command
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::protocol::{ClientMessage, CoreMessage};
    use std::sync::mpsc;

    #[test]
    fn a_bundled_comet_runs_the_core_in_its_resources_and_one_from_the_repo_runs_its_own() {
        let bundled = setup_for(Path::new("/Applications/Comet.app/Contents/MacOS/Comet"), Some("/opt/bun".into()));
        let resources = Path::new("/Applications/Comet.app/Contents/Resources");
        assert_eq!(bundled, Setup { bun: resources.join("bun"), dir: resources.join("core"), args: COMPILED_CORE, instance: None }, "a bundle ignores COMET_BUN and serves ~/.comet");
        let dev = setup_for(Path::new("/code/comet/native/target/debug/comet"), None);
        assert_eq!(dev, Setup { bun: "bun".into(), dir: repo(), args: SOURCE_CORE, instance: Some(DEV_INSTANCE) });
        assert_eq!(setup_for(Path::new("/code/comet/native/target/debug/comet"), Some("/opt/bun".into())).bun, Path::new("/opt/bun"));
    }

    #[test]
    fn a_core_takes_no_token_instance_or_socket_from_the_comet_whose_terminal_started_it() {
        let socket = Path::new("/tmp/cn-env.sock");
        let removed = |instance| {
            let command = command(&Setup { bun: "bun".into(), dir: repo(), args: SOURCE_CORE, instance }, None, socket);
            let args = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect::<Vec<_>>();
            assert_eq!(args, ["core/src/main.ts", "--socket", "/tmp/cn-env.sock"]);
            ["COMET_TOKEN", "COMET_INSTANCE", "COMET_SOCKET"].map(|name| command.get_envs().find(|(key, _)| *key == name).map(|(_, value)| value.map(|v| v.to_string_lossy().into_owned())))
        };
        assert_eq!(removed(None), [Some(None), Some(None), Some(None)], "the installed Comet keeps ~/.comet");
        assert_eq!(removed(Some(DEV_INSTANCE)), [Some(None), Some(Some(DEV_INSTANCE.into())), Some(None)]);
    }

    #[test]
    fn only_the_installed_comet_on_its_own_socket_starts_the_core_through_its_launch_agent() {
        let user = std::env::temp_dir().join(format!("comet-native-launch-agent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&user);
        let agents = user.join("Library/LaunchAgents");
        std::fs::create_dir_all(&agents).unwrap();
        let bundled = Setup { bun: "bun".into(), dir: repo(), args: SOURCE_CORE, instance: None };
        let dev = Setup { bun: "bun".into(), dir: repo(), args: SOURCE_CORE, instance: Some(DEV_INSTANCE) };
        let own = user.join(".comet").join(RUN_FOLDER).join(SOCKET_FILE);
        assert_eq!(launch_agent_plist_in(&bundled, &own, false, Some(&user)), None, "no plist, no launch agent");
        assert_eq!(launch_agent_plist_in(&bundled, &own, false, None), None);
        let plist = agents.join("app.comet.core.plist");
        std::fs::write(&plist, "").unwrap();
        assert_eq!(launch_agent_plist_in(&bundled, &own, false, Some(&user)), Some(plist.clone()));
        assert_eq!(launch_agent_plist_in(&dev, &own, false, Some(&user)), None, "a dev instance spawns its own core");
        let custom = Path::new("/h").join(RUN_FOLDER).join(SOCKET_FILE);
        assert_eq!(launch_agent_plist_in(&bundled, &custom, false, Some(&user)), None, "another COMET_HOME spawns its own core");
        assert_eq!(launch_agent_plist_in(&bundled, &own, true, Some(&user)), None, "an external socket is never started");
        let _ = std::fs::remove_dir_all(&user);
    }

    #[test]
    fn a_core_that_exits_at_start_fails_fast_and_names_its_log() {
        let home = std::env::temp_dir().join(format!("comet-native-early-exit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let setup = Setup { bun: PathBuf::from("/usr/bin/false"), dir: std::env::temp_dir(), args: SOURCE_CORE, instance: None };
        let (socket, external) = target_socket(&setup, Some(&home), None);
        let started = Instant::now();
        let result = connect_or_spawn(&setup, Some(&home), &socket, external);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(matches!(&result, Err(ConnectError::Spawn(reason)) if reason.contains("core.log")));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_core_that_times_out_at_start_is_killed_reaped_and_fails_instead_of_looping() {
        let home = std::env::temp_dir().join(format!("comet-native-timeout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let pid_file = home.join("child.pid");
        const HANG: &[&str] = &["-c", "echo $$ > child.pid && exec /bin/sleep 60", "sh"];
        let setup = Setup { bun: PathBuf::from("/bin/sh"), dir: home.clone(), args: HANG, instance: None };
        let (socket, external) = target_socket(&setup, Some(&home), None);
        let result = connect_or_spawn_within(&setup, Some(&home), &socket, external, None, Duration::from_millis(400));
        assert!(matches!(&result, Err(ConnectError::Spawn(reason)) if reason.contains("did not start in time")));
        let pid: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        // SAFETY: signal 0 only checks whether `pid` exists.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        assert!(!alive, "timed-out core process must be killed and reaped");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn launchd_timeout_returns_connect_without_bootout() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let socket = short_socket("launchd-timeout");
        let booted_out = AtomicBool::new(false);
        let result = wait_for_started(CoreStarter::Launchd("gui/501/app.comet.core".into()), &socket, None, Duration::from_millis(120), &|_| {
            booted_out.store(true, Ordering::SeqCst);
        });
        assert!(matches!(result, Err(ConnectError::Connect(reason)) if reason.contains("did not start in time")));
        assert!(!booted_out.load(Ordering::SeqCst));
    }

    #[test]
    fn launchd_paused_stops_connected_core_and_returns_stopped() {
        use std::os::unix::net::UnixListener;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tungstenite::Message;
        let socket = short_socket("launchd-paused");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let mut ws = fake_core(&listener);
            loop {
                if let Message::Text(text) = ws.read().unwrap() {
                    break serde_json::from_str::<serde_json::Value>(&text).unwrap();
                }
            }
        });
        let control = Control::default();
        control.0.lock().unwrap().paused = true;
        let booted_out = AtomicBool::new(false);
        let result = wait_for_started(CoreStarter::Launchd("gui/501/app.comet.core".into()), &socket, Some(&control), START_TIMEOUT, &|_| {
            booted_out.store(true, Ordering::SeqCst);
        });
        assert!(matches!(result, Err(ConnectError::Stopped)));
        assert!(!booted_out.load(Ordering::SeqCst));
        assert_eq!(server.join().unwrap(), serde_json::json!({ "type": "core.stop" }));
        let _ = std::fs::remove_file(&socket);
    }

    #[test]
    fn launchd_paused_timeout_calls_bootout_and_returns_stopped() {
        let socket = short_socket("launchd-paused-timeout");
        let control = Control::default();
        control.0.lock().unwrap().paused = true;
        let booted_out = Mutex::new(None);
        let result = wait_for_started(CoreStarter::Launchd("gui/501/app.comet.core".into()), &socket, Some(&control), Duration::from_millis(120), &|target| {
            *booted_out.lock().unwrap() = Some(target.to_owned());
        });
        assert!(matches!(result, Err(ConnectError::Stopped)));
        assert_eq!(booted_out.into_inner().unwrap().as_deref(), Some("gui/501/app.comet.core"));
    }

    fn fake_core(listener: &std::os::unix::net::UnixListener) -> WebSocket<UnixStream> {
        welcoming(listener, true)
    }

    fn welcoming(listener: &std::os::unix::net::UnixListener, ok: bool) -> WebSocket<UnixStream> {
        use tungstenite::Message;
        let mut socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        let Message::Text(_hello) = socket.read().unwrap() else { panic!("hello first") };
        let welcome = serde_json::json!({ "type": "welcome", "ok": ok, "protocol": PROTOCOL_VERSION, "minProtocol": MIN_PROTOCOL_VERSION, "maxProtocol": PROTOCOL_VERSION, "coreVersion": "0.0.0", "features": [], "home": "/h", "hostname": "h", "instance": "main" });
        socket.send(Message::text(welcome.to_string())).unwrap();
        socket
    }

    #[test]
    fn a_core_stopped_when_idle_leaves_the_app_stopped_until_it_starts_again() {
        use std::os::unix::net::UnixListener;
        use tungstenite::Message;
        let core = Core { socket: Some(short_socket("stop-idle")), ..Core::default() };
        let listener = UnixListener::bind(core.socket.as_ref().unwrap()).unwrap();
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let mut first = fake_core(&listener);
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Ready(_))));

        core.request_stop(true);
        let stop = loop {
            let Message::Text(text) = first.read().unwrap() else { continue };
            break serde_json::from_str::<serde_json::Value>(&text).unwrap();
        };
        assert_eq!(stop, serde_json::json!({ "type": "core.stop", "whenIdle": true }));
        drop(first);
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Stopped)), "the drained core's exit pauses the app");
        listener.set_nonblocking(true).unwrap();
        std::thread::sleep(reconnect_delay(1) * 2);
        assert!(listener.accept().is_err(), "the app does not connect again on its own");
        listener.set_nonblocking(false).unwrap();

        core.start_again();
        let _second = fake_core(&listener);
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Ready(_))), "Start Core connects again");
        assert!(!core.control.0.lock().unwrap().stop_when_idle);
        core.stop();
        let _ = std::fs::remove_file(core.socket.as_ref().unwrap());
    }

    #[test]
    fn a_core_of_another_version_is_tried_again_only_when_the_user_asks() {
        use std::os::unix::net::UnixListener;
        let core = Core { socket: Some(short_socket("version")), ..Core::default() };
        let listener = UnixListener::bind(core.socket.as_ref().unwrap()).unwrap();
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        for _ in 0..2 {
            let _old = welcoming(&listener, false);
            assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Incompatible(_))));
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(reconnect_delay(1) * 2);
            assert!(listener.accept().is_err(), "the app does not connect again on its own");
            listener.set_nonblocking(false).unwrap();
            core.start_again();
        }
        let _new = fake_core(&listener);
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Ready(_))));
        core.stop();
        let _ = std::fs::remove_file(core.socket.as_ref().unwrap());
    }

    #[test]
    fn a_core_that_did_not_start_is_started_again_when_the_user_asks() {
        let home = std::env::temp_dir().join(format!("comet-native-start-again-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let core = Core { home: Some(home.clone()), socket: Some(home.join("run").join("core.sock")), ..Core::default() };
        let setup = Setup { bun: PathBuf::from("/usr/bin/false"), dir: std::env::temp_dir(), args: SOURCE_CORE, instance: None };
        let queued = core.queued.lock().unwrap().take().unwrap();
        let (send, receive) = mpsc::channel();
        let supervised = core.clone();
        let supervisor = std::thread::spawn(move || supervised.supervise(&setup, &queued, &move |event| drop(send.send(event))));
        for _ in 0..3 {
            assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Failed(reason)) if reason.contains("core.log")));
            // A second event would be a start the user did not ask for, or a state that hides the reason.
            assert!(receive.recv_timeout(Duration::from_millis(300)).is_err());
            core.start_again();
        }
        core.stop();
        supervisor.join().unwrap();
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_socket_from_the_environment_is_external_and_otherwise_it_lives_in_the_instance_run_folder() {
        let dev = Setup { bun: "bun".into(), dir: repo(), args: SOURCE_CORE, instance: Some(DEV_INSTANCE) };
        let home = Path::new("/h");
        assert_eq!(target_socket(&dev, Some(home), Some(Path::new("/s.sock"))), (PathBuf::from("/s.sock"), true));
        assert_eq!(target_socket(&dev, Some(home), None), (home.join(DEV_INSTANCE).join("run").join("core.sock"), false));
        let bundled = Setup { instance: None, ..dev };
        assert_eq!(target_socket(&bundled, Some(home), None), (home.join("run").join("core.sock"), false));
    }

    fn short_socket(test: &str) -> PathBuf {
        let socket = PathBuf::from(format!("/tmp/cn-{test}-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        socket
    }

    pub(crate) fn test_core(test: &str, home: &Path) -> Core {
        Core { home: Some(home.to_owned()), socket: Some(short_socket(test)), ..Core::default() }
    }

    // Another window on the core `core` runs, which it never starts or stops.
    pub(crate) fn another_window(core: &Core) -> Core {
        Core { home: core.home.clone(), socket: core.socket.clone(), external: true, ..Core::default() }
    }

    pub(crate) fn seeded_home(test: &str) -> PathBuf {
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
            Event::Stopped => Err("The core stopped.".into()),
        }
    }

    #[test]
    fn a_dropped_connection_returns_each_unsent_message_to_its_composer_and_drops_the_rest() {
        use crate::protocol::ImageAttachment;
        let (outbox, inbox) = link::queue();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        let send = ClientMessage::SessionSend { tab_id: "t".into(), text: "Add tests".into(), images: vec![image.clone()], follow_up: None, new_worktree: true, client_id: None };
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
        let core = test_core("real-turn", &home);
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        core.send(&ClientMessage::SessionSend { tab_id: "a".into(), text: "Reply with the single word: pong".into(), images: vec![], follow_up: None, new_worktree: false, client_id: None });
        let deadline = Instant::now() + Duration::from_secs(120);
        let (mut busy_seen, mut text, mut rows, mut done) = (false, String::new(), 0, false);
        while !done {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the turn ends in time");
            for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                match message {
                    CoreMessage::SessionRows { tab_id, .. } | CoreMessage::SessionRowsPatch { tab_id, .. } if tab_id == "a" => rows += 1,
                    CoreMessage::SessionEvent { tab_id, event } if tab_id == "a" => match event {
                        crate::protocol::ThreadEvent::Status { busy: true, .. } => busy_seen = true,
                        crate::protocol::ThreadEvent::Status { busy: false, .. } if busy_seen => {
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
        core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&home);
        assert!(text.to_lowercase().contains("pong"), "the answer: {text:?}");
        assert!(rows > 0, "rows follow the turn");
    }

    #[test]
    fn a_terminal_runs_a_shell_in_the_core_and_its_output_fills_the_screen() {
        let home = seeded_home("terminal");
        let core = test_core("terminal", &home);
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
                        CoreMessage::TerminalBytes { id, data, .. } if id == "term" => drop(screen.feed(&data)),
                        _ => {}
                    }
                }
            }
        };
        core.stop_and_shutdown();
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
        let core = test_core("plugin", &home);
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
        core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(sidebar.map(|s| s.id).as_deref(), Some("support.inbox"));
        assert!(nodes > 0, "the sidebar's nodes arrive");
    }

    #[test]
    fn a_settings_change_comes_back_from_the_core_as_settings() {
        let home = seeded_home("settings-update");
        let core = test_core("settings-update", &home);
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        let project = home.join("project").to_string_lossy().into_owned();
        core.send(&ClientMessage::SettingsUpdate { change: serde_json::json!({ "project": { "dir": project, "settings": { "name": "Web", "color": "blue" } }, "appearance": { "uiFont": "Inter" } }), req_id: None });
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
        core.stop_and_shutdown();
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
        let core = test_core("tab-move", &home);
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
        core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(window["active"], "a", "the save arrived");
        assert_eq!(window["tabs"][0]["project"], other.as_str());
    }

    #[test]
    fn a_real_core_sends_the_saved_tabs() {
        let home = seeded_home("saved-tabs");
        let core = test_core("saved-tabs", &home);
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
        core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(window["active"], "a");
        assert_eq!(window["tabs"][0]["id"], "b");
    }

    fn status_pid(socket: &mut WebSocket<UnixStream>) -> u32 {
        use tungstenite::Message;
        socket.get_ref().set_nonblocking(false).unwrap();
        socket.get_ref().set_read_timeout(Some(START_TIMEOUT)).unwrap();
        socket.send(Message::text(serde_json::to_string(&ClientMessage::CoreStatus).unwrap())).unwrap();
        loop {
            if let Message::Text(text) = socket.read().expect("the core answers its status")
                && let Ok(CoreMessage::CoreStatus(status)) = serde_json::from_str(&text)
            {
                return status.pid;
            }
        }
    }

    #[test]
    fn a_standalone_core_outlives_its_client_and_a_second_client_reaches_the_same_pid() {
        let home = seeded_home("outlives");
        let core = test_core("outlives", &home);
        let socket = core.socket.clone().unwrap();
        let setup = setup();
        let mut first = connect_or_spawn(&setup, Some(&home), &socket, false).unwrap_or_else(|_| panic!("the first client starts the core"));
        link::handshake(&mut first, env!("CARGO_PKG_VERSION"), MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, HANDSHAKE_TIMEOUT).unwrap();
        let pid = status_pid(&mut first);
        drop(first);
        std::thread::sleep(Duration::from_millis(200));
        assert!(socket.exists(), "the core keeps listening after its client leaves");

        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        core.send(&ClientMessage::CoreStatus);
        let deadline = Instant::now() + START_TIMEOUT;
        let second = 'outer: loop {
            let event = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the second client hears the status in time");
            for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                if let CoreMessage::CoreStatus(status) = message {
                    break 'outer status.pid;
                }
            }
        };
        core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(second, pid, "the second client reaches the same core");
        assert!(!socket.exists(), "a stop shuts the core down");
    }

    #[test]
    fn an_external_core_under_another_home_reports_its_home_and_outlives_the_client() {
        use std::io::BufRead;
        let root = std::env::temp_dir().join(format!("comet-native-external-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let isolated_home = root.join("isolated_home");
        std::fs::create_dir_all(&isolated_home).unwrap();
        // The core reports `homedir()`, which is HOME as given, while macOS's temp folder sits behind /private.
        let isolated_home = isolated_home.canonicalize().unwrap();
        let socket = short_socket("external");
        let setup = setup();
        let mut command = Command::new(&setup.bun);
        command.args(setup.args).arg("--socket").arg(&socket).current_dir(&setup.dir);
        for (key, _) in std::env::vars_os() {
            let key = key.to_string_lossy();
            if key.starts_with("COMET_") || key == "CLAUDECODE" || key.starts_with("CLAUDE_CODE_") {
                command.env_remove(&*key);
            }
        }
        command.env("HOME", &isolated_home).env("COMET_HOME", isolated_home.join(".comet")).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().expect("bun starts the standalone core");
        let mut stdout = std::io::BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        let ready = loop {
            line.clear();
            assert!(stdout.read_line(&mut line).unwrap() > 0, "the core prints its ready line before it exits");
            if let Ok(ready) = serde_json::from_str::<serde_json::Value>(&line)
                && ready["socket"].is_string()
            {
                break ready;
            }
        };
        assert_eq!(ready["socket"].as_str(), socket.to_str());

        let core = Core { socket: Some(socket.clone()), external: true, ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });
        core.send(&ClientMessage::FsList { path: None, include_hidden: false, req_id: Some("r1".into()) });
        let deadline = Instant::now() + START_TIMEOUT;
        let mut info = None;
        let (path, home) = 'outer: loop {
            match receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the core lists its home in time") {
                Event::Ready(ready) => info = Some(ready),
                event => {
                    for message in messages_of(event).unwrap_or_else(|reason| panic!("{reason}")).1 {
                        if let CoreMessage::FsEntries { path, home, req_id, .. } = message
                            && req_id.as_deref() == Some("r1")
                        {
                            break 'outer (path, home);
                        }
                    }
                }
            }
        };
        let info = info.expect("Ready comes before any message");

        core.stop();
        std::thread::sleep(Duration::from_millis(200));
        let alive = child.try_wait().unwrap().is_none();
        let listening = link::connect_unix(&socket).is_ok();

        // SAFETY: `kill` only sends a signal to the child this test spawned.
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(2);
        while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(&socket);
        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(Path::new(&info.home), isolated_home, "the client takes the core's home, not its own");
        assert!(info.uid.is_some());
        assert_eq!(Path::new(&path), isolated_home);
        assert_eq!(Path::new(&home), isolated_home);
        assert!(alive, "the external core outlives its client");
        assert!(listening, "the external core still listens on its socket");
    }

    #[test]
    fn an_intentional_stop_from_another_client_pauses_instead_of_respawning() {
        use std::os::unix::net::UnixListener;
        use tungstenite::protocol::CloseFrame;
        use tungstenite::protocol::frame::coding::CloseCode;

        let socket = short_socket("cli-stop");
        let listener = UnixListener::bind(&socket).unwrap();
        let core = Core { socket: Some(socket.clone()), ..Core::default() };
        let (send, receive) = mpsc::channel();
        core.start(move |event| {
            let _ = send.send(event);
        });

        let mut ws = fake_core(&listener);
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Ready(_))));
        ws.close(Some(CloseFrame { code: CloseCode::Library(4002), reason: "Core stopped".into() })).unwrap();
        let _ = ws.flush();
        assert!(matches!(receive.recv_timeout(START_TIMEOUT), Ok(Event::Stopped)));
        // Must stay paused and never emit Reconnecting or respawn another core.
        listener.set_nonblocking(true).unwrap();
        assert!(receive.recv_timeout(reconnect_delay(1) * 2).is_err());
        assert!(listener.accept().is_err(), "the app does not reconnect or respawn after an intentional stop");

        core.stop();
        let _ = std::fs::remove_file(&socket);
    }
}
