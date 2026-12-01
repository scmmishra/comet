//! The app's end of the core's WebSocket. One thread reads and writes it, and sleeps until the core sends
//! something or the app has something to send.

use crate::protocol::{CoreMessage, CoreReady};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use tungstenite::{Message, WebSocket};

/// What the app sends. It never waits for the core.
#[derive(Clone)]
pub struct Outbox {
    messages: Sender<String>,
    /// A byte here wakes the socket thread.
    wake: Arc<UnixStream>,
}

/// The other end of an `Outbox`, for the socket thread.
pub struct Inbox {
    messages: Receiver<String>,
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
        // The socket thread is gone only once the core stopped, and then nothing can be sent.
        if self.messages.send(data).is_ok() {
            let _ = (&*self.wake).write(&[0]);
        }
    }
}

impl Inbox {
    /// What the app sent since the last call. It clears the wakes first, so one for a later message stays.
    pub fn take(&self) -> mpsc::TryIter<'_, String> {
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
    let (socket, _) = tungstenite::client(format!("ws://127.0.0.1:{port}/?token={token}"), stream).map_err(|e| e.to_string())?;
    socket.get_ref().set_nonblocking(true).map_err(|e| e.to_string())?;
    Ok(socket)
}

/// Carries messages both ways until the link ends, and says why it did.
pub fn run(mut socket: WebSocket<TcpStream>, inbox: &Inbox, on_message: &dyn Fn(CoreMessage)) -> String {
    let stopped = || "The core stopped.".to_owned();
    // Whether some of what was sent waits in tungstenite's buffer, as the core has not read enough to take it.
    let mut unsent = false;
    loop {
        // Between any two messages read, so a core that never pauses holds nothing back.
        for data in inbox.take() {
            unsent = true;
            match socket.write(Message::text(data)) {
                Ok(()) => {}
                // tungstenite keeps the message for the next flush.
                Err(e) if blocked(&e) => {}
                Err(_) => return stopped(),
            }
        }
        if unsent {
            match socket.flush() {
                Ok(()) => unsent = false,
                Err(e) if blocked(&e) => {}
                Err(_) => return stopped(),
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => match serde_json::from_str(&text) {
                Ok(message) => on_message(message),
                Err(e) => eprintln!("comet: a core message did not decode: {e}"),
            },
            // tungstenite queued the answer to a ping.
            Ok(Message::Ping(_)) => unsent = true,
            Ok(_) => {}
            // Only now is nothing left in tungstenite's own buffer, so only now may the thread sleep.
            Err(e) if blocked(&e) => wait(socket.get_ref(), &inbox.woken, unsent),
            Err(_) => return stopped(),
        }
    }
}

fn blocked(error: &tungstenite::Error) -> bool {
    matches!(error, tungstenite::Error::Io(e) if e.kind() == ErrorKind::WouldBlock)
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
            let _ = on_end.send(run(socket, &inbox, &|m| drop(on_message.send(m))));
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
}
