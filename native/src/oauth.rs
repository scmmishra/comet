// The core may run on another machine, so the browser hands the sign-in back to a
// loopback listener on this Mac, as RFC 8252 describes, and the app passes it on.

use crate::core::Core;
use crate::opening::percent_decoded;
use crate::protocol::ClientMessage;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const PATH: &str = "/callback";
const REQUEST_MAX: usize = 8 * 1024;
const POLL: Duration = Duration::from_millis(50);
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const NOT_FOUND: &[u8] = b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot found";
const PAGE: &str = "You can close this window and return to Comet.";

pub struct Listener {
    pub redirect_uri: String,
    cancelled: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
}

impl Listener {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.done.store(true, Ordering::Relaxed);
    }

    pub fn is_done(&self) -> bool {
        self.done.load(Ordering::Relaxed)
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[derive(Debug, PartialEq)]
pub struct CallbackParams {
    pub state: String,
    pub code: Option<String>,
    pub error: Option<String>,
}

pub fn listen(name: String, core: Core, timeout: Duration) -> Result<Listener, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let cancelled = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let (stop, finished) = (cancelled.clone(), done.clone());
    std::thread::Builder::new()
        .name("comet-oauth".into())
        .spawn(move || {
            serve(&listener, &name, &core, &stop, timeout);
            finished.store(true, Ordering::Relaxed);
        })
        .map_err(|e| e.to_string())?;
    Ok(Listener { redirect_uri: format!("http://127.0.0.1:{port}{PATH}"), cancelled, done })
}

fn serve(listener: &TcpListener, name: &str, core: &Core, stop: &AtomicBool, timeout: Duration) {
    let started = Instant::now();
    while !stop.load(Ordering::Relaxed) && started.elapsed() < timeout {
        match listener.accept() {
            Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(POLL),
            Err(_) => return,
            Ok((stream, _)) => answer(stream, name, core, stop),
        }
    }
}

// Only the core knows whether a callback is the real answer, so the listener stays open until the
// core's listing says the sign-in ended, and the page names no outcome. Comet shows it.
fn answer(mut stream: TcpStream, name: &str, core: &Core, stop: &AtomicBool) {
    // BSD sockets take non-blocking mode from the listener that accepted them.
    if stream.set_nonblocking(false).and_then(|()| stream.set_read_timeout(Some(READ_TIMEOUT))).is_err() {
        return;
    }
    let request = read_head(&mut stream);
    let Some(params) = request.lines().next().and_then(parse_callback) else {
        let _ = stream.write_all(NOT_FOUND);
        return;
    };
    if stop.load(Ordering::Relaxed) {
        return;
    }
    let CallbackParams { state, code, error } = params;
    core.send(&ClientMessage::McpServerSignInComplete { name: name.to_owned(), state, code, error });
    let body = format!("<!doctype html><meta charset=\"utf-8\"><title>Comet</title><p style=\"font-family: -apple-system, sans-serif\">{PAGE}</p>");
    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    let _ = stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body.as_bytes()));
}

fn read_head(stream: &mut TcpStream) -> String {
    let mut data = Vec::new();
    let mut chunk = [0u8; 1024];
    while data.len() < REQUEST_MAX && !data.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => data.extend_from_slice(&chunk[..n]),
        }
    }
    String::from_utf8_lossy(&data).into_owned()
}

pub fn parse_callback(request_line: &str) -> Option<CallbackParams> {
    let mut parts = request_line.split(' ');
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    (path == PATH).then(|| parse_callback_query(query))
}

fn parse_callback_query(query: &str) -> CallbackParams {
    let value = |key: &str| {
        query.split('&').find_map(|pair| pair.strip_prefix(key)?.strip_prefix('=')).and_then(|raw| percent_decoded(&raw.replace('+', " "))).filter(|v| !v.is_empty())
    };
    CallbackParams { state: value("state").unwrap_or_default(), code: value("code"), error: value("error_description").or_else(|| value("error")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(port: &str, head: &str) -> String {
        let mut stream = TcpStream::connect(port).unwrap();
        stream.write_all(head.as_bytes()).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        reply
    }

    fn address(listener: &Listener) -> String {
        listener.redirect_uri.strip_prefix("http://").unwrap().strip_suffix(PATH).unwrap().to_owned()
    }

    #[test]
    fn a_callback_with_a_code_reads_its_code_and_state() {
        assert_eq!(parse_callback("GET /callback?code=abc&state=xyz HTTP/1.1"), Some(CallbackParams { state: "xyz".into(), code: Some("abc".into()), error: None }));
    }

    #[test]
    fn a_refusal_reads_its_description_before_its_error() {
        assert_eq!(
            parse_callback("GET /callback?error=access_denied&error_description=User+denied&state=s1 HTTP/1.1"),
            Some(CallbackParams { state: "s1".into(), code: None, error: Some("User denied".into()) })
        );
        assert_eq!(parse_callback("GET /callback?error=access_denied&state=s1 HTTP/1.1").unwrap().error.as_deref(), Some("access_denied"));
    }

    #[test]
    fn only_a_get_of_the_callback_path_counts() {
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1"), None);
        assert_eq!(parse_callback("POST /callback?code=abc&state=xyz HTTP/1.1"), None);
        assert_eq!(parse_callback("GET /callbacks?code=abc HTTP/1.1"), None);
        assert_eq!(parse_callback(""), None);
        assert_eq!(parse_callback("GET /callback HTTP/1.1"), Some(CallbackParams { state: String::new(), code: None, error: None }));
    }

    #[test]
    fn values_are_percent_decoded_and_empty_ones_are_missing() {
        let params = parse_callback("GET /callback?state=a%2Fb%3D%3D&code=x%20y%2Bz&error= HTTP/1.1").unwrap();
        assert_eq!(params, CallbackParams { state: "a/b==".into(), code: Some("x y+z".into()), error: None });
        assert_eq!(parse_callback("GET /callback?xstate=1&code= HTTP/1.1").unwrap(), CallbackParams { state: String::new(), code: None, error: None });
    }

    #[test]
    fn the_listener_answers_other_paths_with_404_and_passes_the_callback_to_the_core() {
        let core = Core::default();
        let listener = listen("linear".into(), core.clone(), Duration::from_secs(5)).unwrap();
        assert!(listener.redirect_uri.starts_with("http://127.0.0.1:") && listener.redirect_uri.ends_with("/callback"));
        let at = address(&listener);
        let missing = request(&at, "GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(missing.starts_with("HTTP/1.1 404 Not Found"), "{missing}");
        assert!(core.sent().is_empty());
        let done = request(&at, "GET /callback?code=c-123&state=st-9 HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(done.starts_with("HTTP/1.1 200 OK") && done.contains(PAGE), "{done}");
        assert_eq!(core.sent(), vec![json!({ "type": "mcp.server.signInComplete", "name": "linear", "state": "st-9", "code": "c-123" })]);
    }

    #[test]
    fn a_stray_callback_leaves_the_listener_open_for_the_real_answer() {
        let core = Core::default();
        let listener = listen("linear".into(), core.clone(), Duration::from_secs(5)).unwrap();
        let at = address(&listener);
        for state in ["forged", "real"] {
            request(&at, &format!("GET /callback?code=c-{state}&state={state} HTTP/1.1\r\n\r\n"));
            assert_eq!(core.sent(), vec![json!({ "type": "mcp.server.signInComplete", "name": "linear", "state": state, "code": format!("c-{state}") })]);
        }
        assert!(!listener.is_done());
    }

    #[test]
    fn a_refused_sign_in_reaches_the_core_with_its_error() {
        let core = Core::default();
        let listener = listen("linear".into(), core.clone(), Duration::from_secs(5)).unwrap();
        let done = request(&address(&listener), "GET /callback?error=access_denied&state=s HTTP/1.1\r\n\r\n");
        assert!(done.contains(PAGE), "{done}");
        assert_eq!(core.sent(), vec![json!({ "type": "mcp.server.signInComplete", "name": "linear", "state": "s", "error": "access_denied" })]);
    }

    #[test]
    fn dropping_the_listener_stops_it_without_a_message() {
        let core = Core::default();
        let listener = listen("linear".into(), core.clone(), Duration::from_secs(5)).unwrap();
        let at = address(&listener);
        drop(listener);
        let closed = (0..40).any(|_| {
            std::thread::sleep(POLL);
            TcpStream::connect(&at).is_err()
        });
        assert!(closed, "the listener stops once dropped");
        assert!(core.sent().is_empty());
    }
}
