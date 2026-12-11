use crate::protocol::{ClientMessage, CoreInfo, CoreMessage, PROTOCOL_FEATURES, check_welcome};
use std::io::{ErrorKind, Read, Write};
#[cfg(test)]
use std::net::TcpStream;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;
use tungstenite::error::ProtocolError;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error, Message, WebSocket};

pub enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
}

#[derive(Clone)]
pub struct Outbox {
    messages: Sender<Outgoing>,
    wake: Arc<UnixStream>,
}

pub struct Inbox {
    messages: Receiver<Outgoing>,
    woken: UnixStream,
}

pub fn queue() -> (Outbox, Inbox) {
    let (send, receive) = mpsc::channel();
    let (wake, woken) = UnixStream::pair().expect("the system makes a socket pair");
    wake.set_nonblocking(true).and_then(|()| woken.set_nonblocking(true)).expect("a socket takes non-blocking mode");
    (Outbox { messages: send, wake: Arc::new(wake) }, Inbox { messages: receive, woken })
}

impl Outbox {
    pub fn send(&self, data: String) {
        self.push(Outgoing::Text(data));
    }

    pub fn send_binary(&self, data: Vec<u8>) {
        self.push(Outgoing::Binary(data));
    }

    fn push(&self, item: Outgoing) {
        if self.messages.send(item).is_ok() {
            let _ = (&*self.wake).write(&[0]);
        }
    }
}

impl Inbox {
    pub fn take(&self) -> mpsc::TryIter<'_, Outgoing> {
        let mut wakes = [0; 64];
        while matches!((&self.woken).read(&mut wakes), Ok(n) if n == wakes.len()) {}
        self.messages.try_iter()
    }
}

pub(crate) trait SocketStream: Read + Write + AsRawFd {
    fn set_nonblocking(&self, nonblocking: bool) -> std::io::Result<()>;
    fn set_read_timeout(&self, dur: Option<Duration>) -> std::io::Result<()>;
    fn set_write_timeout(&self, dur: Option<Duration>) -> std::io::Result<()>;
}

macro_rules! socket_stream {
    ($stream:ty) => {
        impl SocketStream for $stream {
            fn set_nonblocking(&self, nonblocking: bool) -> std::io::Result<()> {
                <$stream>::set_nonblocking(self, nonblocking)
            }

            fn set_read_timeout(&self, dur: Option<Duration>) -> std::io::Result<()> {
                <$stream>::set_read_timeout(self, dur)
            }

            fn set_write_timeout(&self, dur: Option<Duration>) -> std::io::Result<()> {
                <$stream>::set_write_timeout(self, dur)
            }
        }
    };
}

socket_stream!(UnixStream);
#[cfg(test)]
socket_stream!(TcpStream);

fn config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(None).max_frame_size(None)
}

pub fn connect_unix(path: &Path) -> Result<WebSocket<UnixStream>, String> {
    let stream = UnixStream::connect(path).map_err(|e| e.to_string())?;
    let (socket, _) = tungstenite::client::client_with_config("ws://localhost/", stream, Some(config())).map_err(|e| e.to_string())?;
    socket.get_ref().set_nonblocking(true).map_err(|e| e.to_string())?;
    Ok(socket)
}

#[cfg(test)]
fn connect_tcp(port: u16) -> Result<WebSocket<TcpStream>, String> {
    let stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    stream.set_nodelay(true).map_err(|e| e.to_string())?;
    let (socket, _) = tungstenite::client::client_with_config(format!("ws://127.0.0.1:{port}/"), stream, Some(config())).map_err(|e| e.to_string())?;
    socket.get_ref().set_nonblocking(true).map_err(|e| e.to_string())?;
    Ok(socket)
}

#[derive(Debug, PartialEq)]
pub enum HandshakeError {
    Incompatible(String),
    Transport(String),
}

pub fn handshake<S: SocketStream>(socket: &mut WebSocket<S>, app_version: &str, client_min: u32, client_max: u32, timeout: Duration) -> Result<CoreInfo, HandshakeError> {
    let transport = |e: std::io::Error| HandshakeError::Transport(e.to_string());
    let stream = socket.get_ref();
    stream.set_nonblocking(false).map_err(transport)?;
    stream.set_read_timeout(Some(timeout)).map_err(transport)?;
    stream.set_write_timeout(Some(timeout)).map_err(transport)?;
    let hello = ClientMessage::Hello {
        protocol: client_max,
        min_protocol: client_min,
        app_version: app_version.to_owned(),
        features: PROTOCOL_FEATURES.iter().map(|&f| f.to_owned()).collect(),
    };
    let hello = serde_json::to_string(&hello).map_err(|e| HandshakeError::Transport(e.to_string()))?;
    socket.send(Message::text(hello)).map_err(|e| HandshakeError::Transport(e.to_string()))?;
    let info = loop {
        match socket.read() {
            Ok(Message::Text(text)) => match serde_json::from_str::<CoreMessage>(&text) {
                Ok(welcome @ CoreMessage::Welcome { .. }) => break check_welcome(welcome, client_min, client_max).map_err(HandshakeError::Incompatible)?,
                Ok(_) => return Err(HandshakeError::Transport("Expected welcome from core.".into())),
                Err(e) => return Err(HandshakeError::Transport(format!("The core's welcome did not decode: {e}"))),
            },
            Ok(Message::Ping(payload)) => socket.send(Message::Pong(payload)).map_err(|e| HandshakeError::Transport(e.to_string()))?,
            Ok(Message::Close(frame)) => return Err(HandshakeError::Transport(stopped(frame.map(|f| f.reason.to_string())))),
            Ok(_) => {}
            Err(Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return Err(HandshakeError::Transport("The core did not answer the handshake in time.".into()));
            }
            Err(e) => return Err(HandshakeError::Transport(stopped(cause(e)))),
        }
    };
    let stream = socket.get_ref();
    stream.set_read_timeout(None).map_err(transport)?;
    stream.set_write_timeout(None).map_err(transport)?;
    stream.set_nonblocking(true).map_err(transport)?;
    Ok(info)
}

const MAX_BATCH: usize = 64;
const CLOSE_CORE_STOPPED: u16 = 4002;

#[derive(Debug, PartialEq)]
pub enum LinkEnd {
    Stopped,
    Disconnected(String),
}

pub fn run<S: SocketStream>(mut socket: WebSocket<S>, inbox: &Inbox, on_batch: &dyn Fn(Vec<CoreMessage>)) -> LinkEnd {
    let mut unsent = false;
    loop {
        for data in inbox.take() {
            unsent = true;
            let frame = match data {
                Outgoing::Text(text) => Message::text(text),
                Outgoing::Binary(bytes) => Message::binary(bytes),
            };
            match socket.write(frame) {
                Ok(()) => {}
                Err(e) if blocked(&e) => {}
                Err(e) => return end_from_error(&mut socket, e),
            }
        }
        if unsent {
            match socket.flush() {
                Ok(()) => unsent = false,
                Err(e) if blocked(&e) => {}
                Err(e) => return end_from_error(&mut socket, e),
            }
        }
        let mut batch = Vec::new();
        let mut should_wait = false;
        while batch.len() < MAX_BATCH {
            match socket.read() {
                Ok(Message::Text(text)) => match serde_json::from_str(&text) {
                    Ok(message) => batch.push(message),
                    Err(e) => eprintln!("comet: a core message did not decode: {e}"),
                },
                Ok(Message::Binary(bytes)) => match crate::core::pty_frame::decode_output(&bytes) {
                    Ok((id, data, replay)) => batch.push(CoreMessage::TerminalBytes { id, data, replay }),
                    Err(e) => eprintln!("comet: a binary core message did not decode: {e}"),
                },
                Ok(Message::Ping(_)) => {
                    unsent = true;
                    break;
                }
                Ok(Message::Close(frame)) => {
                    if !batch.is_empty() {
                        on_batch(batch);
                    }
                    return end_from_close(frame);
                }
                Ok(_) => {}
                Err(e) if blocked(&e) => {
                    should_wait = true;
                    break;
                }
                Err(e) => {
                    if !batch.is_empty() {
                        on_batch(batch);
                    }
                    return LinkEnd::Disconnected(stopped(cause(e)));
                }
            }
        }
        if !batch.is_empty() {
            on_batch(batch);
        }
        if should_wait {
            wait(socket.get_ref(), &inbox.woken, unsent);
        }
    }
}

fn end_from_close(frame: Option<tungstenite::protocol::CloseFrame>) -> LinkEnd {
    if let Some(frame) = frame {
        if u16::from(frame.code) == CLOSE_CORE_STOPPED {
            return LinkEnd::Stopped;
        }
        return LinkEnd::Disconnected(stopped(Some(frame.reason.to_string())));
    }
    LinkEnd::Disconnected(stopped(None))
}

fn end_from_error<S: SocketStream>(socket: &mut WebSocket<S>, error: Error) -> LinkEnd {
    loop {
        match socket.read() {
            Ok(Message::Close(frame)) => return end_from_close(frame),
            Ok(_) => {}
            Err(_) => return LinkEnd::Disconnected(stopped(cause(error))),
        }
    }
}

fn stopped(cause: Option<String>) -> String {
    match cause.filter(|cause| !cause.is_empty()) {
        Some(cause) => format!("The core stopped. {cause}"),
        None => "The core stopped.".into(),
    }
}

fn cause(error: Error) -> Option<String> {
    match error {
        Error::ConnectionClosed | Error::AlreadyClosed | Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => None,
        Error::Io(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe) => None,
        error => Some(error.to_string()),
    }
}

fn blocked(error: &Error) -> bool {
    matches!(error, Error::Io(e) if e.kind() == ErrorKind::WouldBlock)
}

fn wait<S: AsRawFd>(socket: &S, woken: &UnixStream, write: bool) {
    let watch = |fd, events| libc::pollfd { fd, events, revents: 0 };
    let mut fds = [watch(socket.as_raw_fd(), if write { libc::POLLIN | libc::POLLOUT } else { libc::POLLIN }), watch(woken.as_raw_fd(), libc::POLLIN)];
    // SAFETY: the array outlives the call, and its length goes with it. A signal ends the wait early, and the
    // caller then reads, finds nothing and waits again.
    unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::net::TcpListener;
    use std::thread;
    use std::time::{Duration, Instant};

    const MESSAGE: &str = r#"{"type":"error","message":"hello"}"#;
    const SOON: Duration = Duration::from_millis(250);
    const LATE: Duration = Duration::from_secs(10);

    fn frame(text: &str) -> Vec<u8> {
        let mut frame = vec![0x81];
        match text.len() {
            n @ 0..126 => frame.push(n as u8),
            n => {
                frame.push(127);
                frame.extend((n as u64).to_be_bytes());
            }
        }
        frame.extend(text.as_bytes());
        frame
    }

    struct Linked {
        core: WebSocket<TcpStream>,
        outbox: Outbox,
        messages: Receiver<CoreMessage>,
        ended: Receiver<String>,
    }

    fn linked() -> Linked {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (outbox, inbox) = queue();
        let (on_message, messages) = mpsc::channel();
        let (on_end, ended) = mpsc::channel();
        thread::spawn(move || {
            let socket = connect_tcp(port).unwrap();
            let _ = on_end.send(match run(socket, &inbox, &|batch| {
                for m in batch {
                    let _ = on_message.send(m);
                }
            }) {
                LinkEnd::Stopped => "The core stopped.".into(),
                LinkEnd::Disconnected(reason) => reason,
            });
        });
        let core = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        core.get_ref().set_read_timeout(Some(LATE)).unwrap();
        Linked { core, outbox, messages, ended }
    }

    #[test]
    fn a_message_goes_out_at_once_while_the_core_sends_without_a_pause() {
        let mut l = linked();
        let mut core = l.core.get_ref().try_clone().unwrap();
        thread::spawn(move || {
            let burst = frame(MESSAGE).repeat(1000);
            let until = Instant::now() + Duration::from_secs(2);
            while Instant::now() < until && core.write_all(&burst).is_ok() {}
        });
        l.messages.recv_timeout(LATE).unwrap();
        thread::sleep(Duration::from_millis(100));
        let sent = Instant::now();
        l.outbox.send("ctrl-c".into());
        assert_eq!(l.core.read().unwrap(), Message::text("ctrl-c"));
        assert!(sent.elapsed() < SOON, "it took {:?}", sent.elapsed());
    }

    #[test]
    fn a_message_goes_out_at_once_while_the_core_is_quiet() {
        let mut l = linked();
        for n in 0..20 {
            thread::sleep(Duration::from_millis(5));
            let sent = Instant::now();
            l.outbox.send(n.to_string());
            assert_eq!(l.core.read().unwrap(), Message::text(n.to_string()));
            assert!(sent.elapsed() < SOON, "it took {:?}", sent.elapsed());
        }
    }

    #[test]
    fn messages_sent_before_the_thread_waits_or_all_at_once_arrive_in_order() {
        let mut l = linked();
        for n in 0..20_000 {
            l.outbox.send(n.to_string());
        }
        for n in 0..20_000 {
            assert_eq!(l.core.read().unwrap(), Message::text(n.to_string()));
        }
    }

    #[test]
    fn every_message_of_one_packet_is_read_before_the_thread_waits() {
        let l = linked();
        l.core.get_ref().write_all(&frame(MESSAGE).repeat(50)).unwrap();
        for _ in 0..50 {
            l.messages.recv_timeout(LATE).unwrap();
        }
    }

    #[test]
    fn a_message_goes_out_while_half_a_frame_has_come_and_the_frame_still_arrives_whole() {
        let mut l = linked();
        let frame = frame(MESSAGE);
        for cut in [1, frame.len() / 2] {
            l.core.get_ref().write_all(&frame[..cut]).unwrap();
            thread::sleep(Duration::from_millis(20));
            let sent = Instant::now();
            l.outbox.send("key".into());
            assert_eq!(l.core.read().unwrap(), Message::text("key"));
            assert!(sent.elapsed() < SOON, "it took {:?}", sent.elapsed());
            assert!(l.messages.try_recv().is_err());
            l.core.get_ref().write_all(&frame[cut..]).unwrap();
            assert!(matches!(l.messages.recv_timeout(LATE).unwrap(), CoreMessage::Error { message, .. } if message == "hello"));
        }
    }

    #[test]
    fn the_core_s_messages_are_read_while_it_takes_none_and_what_waits_goes_out_once_it_does() {
        let mut l = linked();
        let large = "x".repeat(12 << 20);
        l.outbox.send(large.clone());
        l.outbox.send("after".into());
        thread::sleep(Duration::from_millis(50));
        let words = "y".repeat(12 << 20);
        l.core.get_ref().write_all(&frame(&format!(r#"{{"type":"error","message":"{words}"}}"#))).unwrap();
        assert!(matches!(l.messages.recv_timeout(LATE).unwrap(), CoreMessage::Error { message, .. } if message == words));
        assert!(l.core.read().unwrap() == Message::text(large));
        assert_eq!(l.core.read().unwrap(), Message::text("after"));
    }

    #[test]
    fn a_ping_is_answered() {
        let mut l = linked();
        l.core.send(Message::Ping("p".into())).unwrap();
        assert_eq!(l.core.read().unwrap(), Message::Pong("p".into()));
    }

    #[test]
    fn the_link_ends_when_the_core_goes_away_even_inside_a_frame() {
        for part in [&b""[..], &frame(MESSAGE)[..9]] {
            let l = linked();
            l.core.get_ref().write_all(part).unwrap();
            drop(l.core);
            assert_eq!(l.ended.recv_timeout(LATE).unwrap(), "The core stopped.");
        }
    }

    #[test]
    fn a_message_over_16_mib_is_read() {
        let l = linked();
        let words = "y".repeat(70 << 20);
        l.core.get_ref().write_all(&frame(&format!(r#"{{"type":"error","message":"{words}"}}"#))).unwrap();
        assert!(matches!(l.messages.recv_timeout(LATE).unwrap(), CoreMessage::Error { message, .. } if message == words));
    }

    #[test]
    fn the_link_s_end_tells_the_reason_the_core_gave() {
        use tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
        let end = |reason: &'static str| {
            let mut l = linked();
            l.core.close(Some(CloseFrame { code: CloseCode::Size, reason: reason.into() })).unwrap();
            l.ended.recv_timeout(LATE).unwrap()
        };
        assert_eq!(end("Received too big message"), "The core stopped. Received too big message");
        assert_eq!(end(""), "The core stopped.");
    }

    #[test]
    fn the_core_s_reason_is_told_when_a_write_finds_the_link_gone() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = thread::spawn(move || tungstenite::accept(listener.accept().unwrap().0).unwrap());
        let mut socket = connect_tcp(port).unwrap();
        let core = accepted.join().unwrap();
        core.get_ref().write_all(&[0x88, 6, 0x03, 0xf3, b'g', b'o', b'n', b'e']).unwrap();
        drop(core);
        thread::sleep(Duration::from_millis(50));
        socket.get_ref().shutdown(std::net::Shutdown::Write).unwrap();
        let error = socket.send(Message::text("x")).unwrap_err();
        assert_eq!(end_from_error(&mut socket, error), LinkEnd::Disconnected("The core stopped. gone".into()));
    }

    #[test]
    fn binary_pty_frames_round_trip_in_both_directions() {
        let mut l = linked();
        let mut bin = vec![crate::core::pty_frame::PTY_OUTPUT, 4];
        bin.extend_from_slice(b"t-99");
        bin.extend_from_slice(b"\x1b[32mok");
        l.core.send(Message::binary(bin)).unwrap();
        let decoded = l.messages.recv_timeout(LATE).unwrap();
        assert!(matches!(decoded, CoreMessage::TerminalBytes { ref id, ref data, replay: false } if id == "t-99" && data == b"\x1b[32mok"));

        let input = crate::core::pty_frame::encode_input("t-99", b"pwd\r");
        l.outbox.send_binary(input.clone());
        assert_eq!(l.core.read().unwrap(), Message::binary(input));
    }

    const WELCOME: &str = r#"{"type":"welcome","ok":true,"protocol":1,"minProtocol":1,"maxProtocol":2,"coreVersion":"0.9.0","features":["binary-pty"],"home":"/Users/me","hostname":"studio.local","uid":501,"instance":"main"}"#;

    fn shake(timeout: Duration, core: impl FnOnce(&mut WebSocket<TcpStream>) + Send + 'static) -> Result<CoreInfo, HandshakeError> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = thread::spawn(move || {
            let mut socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            socket.get_ref().set_read_timeout(Some(LATE)).unwrap();
            let Message::Text(hello) = socket.read().unwrap() else { panic!("hello first") };
            let hello: Value = serde_json::from_str(&hello).unwrap();
            assert_eq!(hello, serde_json::json!({ "type": "hello", "protocol": 1, "minProtocol": 1, "appVersion": "9.9.9", "features": crate::protocol::PROTOCOL_FEATURES }));
            core(&mut socket);
            socket
        });
        let mut socket = connect_tcp(port).unwrap();
        let result = handshake(&mut socket, "9.9.9", 1, 1, timeout);
        if result.is_ok() {
            assert!(matches!(socket.read(), Err(e) if blocked(&e)), "the link reads without blocking again");
        }
        drop(served.join().unwrap());
        result
    }

    #[test]
    fn a_handshake_returns_what_the_core_said() {
        let info = shake(LATE, |s| s.send(Message::text(WELCOME)).unwrap()).unwrap();
        assert_eq!(
            info,
            CoreInfo {
                protocol: 1,
                min_protocol: 1,
                max_protocol: 2,
                core_version: "0.9.0".into(),
                features: vec!["binary-pty".into()],
                home: "/Users/me".into(),
                hostname: "studio.local".into(),
                uid: Some(501),
                instance: "main".into(),
            }
        );
    }

    #[test]
    fn a_ping_before_the_welcome_is_answered() {
        let info = shake(LATE, |s| {
            s.send(Message::Ping("p".into())).unwrap();
            assert_eq!(s.read().unwrap(), Message::Pong("p".into()));
            s.send(Message::text(WELCOME)).unwrap();
        });
        assert_eq!(info.unwrap().hostname, "studio.local");
    }

    #[test]
    fn a_refusal_gives_the_core_s_reason() {
        let refusal = r#"{"type":"welcome","ok":false,"protocol":1,"minProtocol":2,"maxProtocol":2,"coreVersion":"1.0.0","reason":"Update Comet."}"#;
        assert_eq!(shake(LATE, move |s| s.send(Message::text(refusal)).unwrap()), Err(HandshakeError::Incompatible("Update Comet.".into())));
    }

    #[test]
    fn a_protocol_outside_the_app_s_range_is_incompatible() {
        let welcome = WELCOME.replace(r#""protocol":1"#, r#""protocol":2"#);
        assert_eq!(
            shake(LATE, move |s| s.send(Message::text(welcome)).unwrap()),
            Err(HandshakeError::Incompatible("Core negotiated protocol v2, which this app does not support (supports v1..=v1).".into()))
        );
    }

    #[test]
    fn another_message_before_the_welcome_fails_the_handshake() {
        assert_eq!(shake(LATE, |s| s.send(Message::text(MESSAGE)).unwrap()), Err(HandshakeError::Transport("Expected welcome from core.".into())));
    }

    #[test]
    fn a_silent_core_times_the_handshake_out() {
        let result = shake(Duration::from_millis(100), |_| thread::sleep(Duration::from_millis(400)));
        assert_eq!(result, Err(HandshakeError::Transport("The core did not answer the handshake in time.".into())));
    }

    #[test]
    fn ready_frames_arrive_in_batches() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_outbox, inbox) = queue();
        let (on_batch, batches) = mpsc::channel();
        thread::spawn(move || {
            let socket = connect_tcp(port).unwrap();
            let _ = run(socket, &inbox, &|batch| {
                let _ = on_batch.send(batch.len());
            });
        });
        let core = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        core.get_ref().write_all(&frame(MESSAGE).repeat(50)).unwrap();
        let mut total = 0;
        let mut calls = 0;
        while total < 50 {
            total += batches.recv_timeout(LATE).unwrap();
            calls += 1;
        }
        assert_eq!(total, 50);
        assert!(calls < 50, "expected fewer batched callbacks than 50, got {calls}");
    }

    #[test]
    fn a_unix_socket_link_shakes_hands_and_carries_messages_both_ways() {
        let path = std::path::PathBuf::from(format!("/tmp/cn-link-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let served = thread::spawn(move || {
            let mut socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            socket.get_ref().set_read_timeout(Some(LATE)).unwrap();
            let Message::Text(hello) = socket.read().unwrap() else { panic!("hello first") };
            assert_eq!(serde_json::from_str::<Value>(&hello).unwrap()["type"], "hello");
            socket.send(Message::text(WELCOME)).unwrap();
            socket.send(Message::text(MESSAGE)).unwrap();
            assert_eq!(socket.read().unwrap(), Message::text("ping"));
        });
        let mut socket = connect_unix(&path).unwrap();
        let info = handshake(&mut socket, "9.9.9", 1, 1, LATE).unwrap();
        assert_eq!(info.hostname, "studio.local");
        let (outbox, inbox) = queue();
        let (on_message, messages) = mpsc::channel();
        let ran = thread::spawn(move || {
            run(socket, &inbox, &|batch| {
                for m in batch {
                    let _ = on_message.send(m);
                }
            })
        });
        assert!(matches!(messages.recv_timeout(LATE).unwrap(), CoreMessage::Error { message, .. } if message == "hello"));
        outbox.send("ping".into());
        served.join().unwrap();
        assert_eq!(ran.join().unwrap(), LinkEnd::Disconnected("The core stopped.".into()));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn close_code_4002_reports_an_intentional_stop() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_outbox, inbox) = queue();
        let ran = thread::spawn(move || run(connect_tcp(port).unwrap(), &inbox, &|_| {}));
        let mut core = tungstenite::accept(listener.accept().unwrap().0).unwrap();
        core.close(Some(tungstenite::protocol::CloseFrame { code: tungstenite::protocol::frame::coding::CloseCode::Library(CLOSE_CORE_STOPPED), reason: "Core stopped".into() })).unwrap();
        let _ = core.flush();
        assert_eq!(ran.join().unwrap(), LinkEnd::Stopped);
    }
}
