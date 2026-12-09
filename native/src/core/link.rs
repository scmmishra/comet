//! The app's end of the core's WebSocket. One thread reads and writes it, and sleeps until the core sends
//! something or the app has something to send.

use crate::protocol::{CoreMessage, CoreReady};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use tungstenite::error::ProtocolError;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error, Message, WebSocket};

/// An outgoing WebSocket payload queued for the core socket thread.
pub enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
}

/// What the app sends. It never waits for the core.
#[derive(Clone)]
pub struct Outbox {
    messages: Sender<Outgoing>,
    /// A byte here wakes the socket thread.
    wake: Arc<UnixStream>,
}

/// The other end of an `Outbox`, for the socket thread.
pub struct Inbox {
    messages: Receiver<Outgoing>,
    woken: UnixStream,
}

pub fn queue() -> (Outbox, Inbox) {
    let (send, receive) = mpsc::channel();
    let (wake, woken) = UnixStream::pair().expect("the system makes a socket pair");
    // A full pipe has woken the thread already, so a wake never waits. Neither does clearing it.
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
        // The socket thread is gone only once the core stopped, and then nothing can be sent.
        if self.messages.send(item).is_ok() {
            let _ = (&*self.wake).write(&[0]);
        }
    }
}

impl Inbox {
    /// What the app sent since the last call. It clears the wakes first, so one for a later message stays.
    pub fn take(&self) -> mpsc::TryIter<'_, Outgoing> {
        let mut wakes = [0; 64];
        while matches!((&self.woken).read(&mut wakes), Ok(n) if n == wakes.len()) {}
        self.messages.try_iter()
    }
}

/// Opens the WebSocket. Nothing that reads or writes it waits, once its handshake is done.
pub fn connect(ready: &CoreReady) -> Result<WebSocket<TcpStream>, String> {
    let CoreReady { port, token } = ready;
    let stream = TcpStream::connect(("127.0.0.1", *port)).map_err(|e| e.to_string())?;
    // A key pressed in a terminal goes out now, not once the last one's packet is acknowledged.
    stream.set_nodelay(true).map_err(|e| e.to_string())?;
    // A thread's history can run to any size with its images, and the core is Comet's own, so nothing it sends is
    // refused for its size.
    let config = WebSocketConfig::default().max_message_size(None).max_frame_size(None);
    let (socket, _) = tungstenite::client::client_with_config(format!("ws://127.0.0.1:{port}/?token={token}"), stream, Some(config)).map_err(|e| e.to_string())?;
    socket.get_ref().set_nonblocking(true).map_err(|e| e.to_string())?;
    Ok(socket)
}

/// Maximum frames coalesced into one `on_batch` callback so outgoing messages still flush under a read flood.
const MAX_BATCH: usize = 64;

/// Carries messages both ways until the link ends, and says why it did.
pub fn run(mut socket: WebSocket<TcpStream>, inbox: &Inbox, on_batch: &dyn Fn(Vec<CoreMessage>)) -> String {
    // Whether some of what was sent waits in tungstenite's buffer, as the core has not read enough to take it.
    let mut unsent = false;
    loop {
        // Between any two batches read, so a core that never pauses holds nothing back.
        for data in inbox.take() {
            unsent = true;
            let frame = match data {
                Outgoing::Text(text) => Message::text(text),
                Outgoing::Binary(bytes) => Message::binary(bytes),
            };
            match socket.write(frame) {
                Ok(()) => {}
                // tungstenite keeps the message for the next flush.
                Err(e) if blocked(&e) => {}
                Err(e) => return stopped(last_words(&mut socket, e)),
            }
        }
        if unsent {
            match socket.flush() {
                Ok(()) => unsent = false,
                Err(e) if blocked(&e) => {}
                Err(e) => return stopped(last_words(&mut socket, e)),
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
                    Ok((id, data)) => batch.push(CoreMessage::TerminalBytes { id, data }),
                    Err(e) => eprintln!("comet: a binary core message did not decode: {e}"),
                },
                // tungstenite queued the answer to a ping.
                Ok(Message::Ping(_)) => {
                    unsent = true;
                    break;
                }
                Ok(Message::Close(frame)) => {
                    if !batch.is_empty() {
                        on_batch(batch);
                    }
                    return stopped(frame.map(|f| f.reason.to_string()));
                }
                Ok(_) => {}
                // Only now is nothing left in tungstenite's own buffer, so only now may the thread sleep.
                Err(e) if blocked(&e) => {
                    should_wait = true;
                    break;
                }
                Err(e) => {
                    if !batch.is_empty() {
                        on_batch(batch);
                    }
                    return stopped(cause(e));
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

/// Says that the link ended, and why when something said so.
fn stopped(cause: Option<String>) -> String {
    match cause.filter(|cause| !cause.is_empty()) {
        Some(cause) => format!("The core stopped. {cause}"),
        None => "The core stopped.".into(),
    }
}

/// What an error says beyond that the connection is gone, which is all a core that exited leaves.
fn cause(error: Error) -> Option<String> {
    match error {
        Error::ConnectionClosed | Error::AlreadyClosed | Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => None,
        Error::Io(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe) => None,
        error => Some(error.to_string()),
    }
}

/// Why the link ended, once a write failed with `error`. A core that ends it sends its reason first, which may wait unread.
fn last_words(socket: &mut WebSocket<TcpStream>, error: Error) -> Option<String> {
    loop {
        match socket.read() {
            Ok(Message::Close(frame)) => return frame.map(|f| f.reason.to_string()),
            Ok(_) => {}
            Err(_) => return cause(error),
        }
    }
}

fn blocked(error: &Error) -> bool {
    matches!(error, Error::Io(e) if e.kind() == ErrorKind::WouldBlock)
}

/// Sleeps until the core sent something, the app woke the thread, or, with `write`, the core can take more. It
/// watches for messages while a write waits too, since the core may read nothing until what it sent is taken.
fn wait(socket: &TcpStream, woken: &UnixStream, write: bool) {
    let watch = |fd, events| libc::pollfd { fd, events, revents: 0 };
    let mut fds = [watch(socket.as_raw_fd(), if write { libc::POLLIN | libc::POLLOUT } else { libc::POLLIN }), watch(woken.as_raw_fd(), libc::POLLIN)];
    // SAFETY: the array outlives the call, and its length goes with it. A signal ends the wait early, and the
    // caller then reads, finds nothing and waits again.
    unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;
    use std::time::{Duration, Instant};

    const MESSAGE: &str = r#"{"type":"error","message":"hello"}"#;
    const SOON: Duration = Duration::from_millis(250);
    const LATE: Duration = Duration::from_secs(10);

    /// A text frame as a server sends it, unmasked.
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
        /// The core's end.
        core: WebSocket<TcpStream>,
        outbox: Outbox,
        messages: Receiver<CoreMessage>,
        ended: Receiver<String>,
    }

    /// A link to a local server, with its thread running.
    fn linked() -> Linked {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let ready = CoreReady { port: listener.local_addr().unwrap().port(), token: "test".into() };
        let (outbox, inbox) = queue();
        let (on_message, messages) = mpsc::channel();
        let (on_end, ended) = mpsc::channel();
        thread::spawn(move || {
            let socket = connect(&ready).unwrap();
            let _ = on_end.send(run(socket, &inbox, &|batch| {
                for m in batch {
                    let _ = on_message.send(m);
                }
            }));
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
        // More wakes than the socket pair holds.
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
        // The core writes more than the sockets hold before it reads, so it ends only if the app reads.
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
        let ready = CoreReady { port: listener.local_addr().unwrap().port(), token: "test".into() };
        let accepted = thread::spawn(move || tungstenite::accept(listener.accept().unwrap().0).unwrap());
        let mut socket = connect(&ready).unwrap();
        let core = accepted.join().unwrap();
        // A close frame with code 1011, waiting unread while the app's writes fail.
        core.get_ref().write_all(&[0x88, 6, 0x03, 0xf3, b'g', b'o', b'n', b'e']).unwrap();
        drop(core);
        thread::sleep(Duration::from_millis(50));
        socket.get_ref().shutdown(std::net::Shutdown::Write).unwrap();
        let error = socket.send(Message::text("x")).unwrap_err();
        assert_eq!(stopped(last_words(&mut socket, error)), "The core stopped. gone");
    }

    #[test]
    fn binary_pty_frames_round_trip_in_both_directions() {
        let mut l = linked();
        let mut bin = vec![crate::core::pty_frame::PTY_OUTPUT, 4];
        bin.extend_from_slice(b"t-99");
        bin.extend_from_slice(b"\x1b[32mok");
        l.core.send(Message::binary(bin)).unwrap();
        let decoded = l.messages.recv_timeout(LATE).unwrap();
        assert!(matches!(decoded, CoreMessage::TerminalBytes { ref id, ref data } if id == "t-99" && data == b"\x1b[32mok"));

        let input = crate::core::pty_frame::encode_input("t-99", b"pwd\r");
        l.outbox.send_binary(input.clone());
        assert_eq!(l.core.read().unwrap(), Message::binary(input));
    }

    #[test]
    fn ready_frames_arrive_in_batches() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let ready = CoreReady { port: listener.local_addr().unwrap().port(), token: "test".into() };
        let (_outbox, inbox) = queue();
        let (on_batch, batches) = mpsc::channel();
        thread::spawn(move || {
            let socket = connect(&ready).unwrap();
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
}
