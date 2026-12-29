use std::fmt::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const SCHEMES: [&str; 2] = ["http://", "https://"];
/// Punctuation at the end of an address or a path in a text belongs to the text.
const PUNCTUATION: [char; 8] = ['.', ',', ';', ':', '!', '?', '\'', '"'];
pub const BRACKETS: [(char, char); 3] = [('(', ')'), ('[', ']'), ('{', '}')];

/// The address that typed words name. A server on this Mac or its network rarely has a certificate, so it gets
/// `http://`, and any other host gets `https://`.
pub fn typed(words: &str) -> Option<String> {
    let words = words.trim();
    if words.is_empty() || words.contains("://") {
        return (!words.is_empty()).then(|| words.to_owned());
    }
    let place = place(words);
    let host = host(place);
    let nearby = is_loopback_host(host) || host.parse::<IpAddr>().is_ok() || place.len() > host.len() || [".local", ".test"].iter().any(|end| host.ends_with(end));
    Some(format!("{}{words}", SCHEMES[usize::from(!nearby)]))
}

pub fn is_web(url: &str) -> bool {
    after_scheme(url).is_some()
}

/// A web address with what may not stand in one encoded, or nothing for an address of another kind. Before macOS 14,
/// `NSURL` refuses an address with a space or an accent, which browsers take.
pub fn loadable(url: &str) -> Option<String> {
    let rest = after_scheme(url)?;
    let mut loadable = url[..url.len() - rest.len()].to_owned();
    let (mut path, mut fragment) = (true, false);
    for (at, char) in rest.char_indices() {
        path &= !matches!(char, '?' | '#');
        let escape = char == '%' && rest.as_bytes().get(at + 1..at + 3).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit));
        match char {
            // A browser reads it as a slash, so an encoded one would name another host.
            '\\' if path => loadable.push('/'),
            '%' if escape => loadable.push('%'),
            '#' if !fragment => loadable.push('#'),
            '#' | '%' | ' ' | '"' | '<' | '>' | '\\' | '^' | '`' | '{' | '|' | '}' => write!(loadable, "%{:02X}", char as u32).expect("a string takes it"),
            _ if char.is_ascii_graphic() => loadable.push(char),
            _ => char.encode_utf8(&mut [0; 4]).bytes().for_each(|byte| write!(loadable, "%{byte:02X}").expect("a string takes it")),
        }
        fragment |= char == '#';
    }
    Some(loadable)
}

/// An address or a path in a text without the punctuation after it. A closing bracket stays if one opened in it.
pub fn without_punctuation(mut address: &str) -> &str {
    loop {
        let trimmed = address.trim_end_matches(PUNCTUATION);
        let unopened = |(open, close): &(char, char)| trimmed.ends_with(*close) && trimmed.matches(*open).count() < trimmed.matches(*close).count();
        let trimmed = if BRACKETS.iter().any(unopened) { &trimmed[..trimmed.len() - 1] } else { trimmed };
        if trimmed.len() == address.len() {
            return address;
        }
        address = trimmed;
    }
}

/// Whether the address is of a server on this Mac.
pub fn is_loopback(url: &str) -> bool {
    after_scheme(url).is_some_and(|rest| is_loopback_host(host(place(rest))))
}

/// The host and port of an address, such as `localhost:3000`.
pub fn site(url: &str) -> &str {
    after_scheme(url).map_or(url, place)
}

fn after_scheme(url: &str) -> Option<&str> {
    SCHEMES.iter().find_map(|scheme| url.get(..scheme.len()).filter(|start| start.eq_ignore_ascii_case(scheme)).map(|_| &url[scheme.len()..]))
}

fn place(rest: &str) -> &str {
    let end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let place = &rest[..end];
    place.rsplit_once('@').map_or(place, |(_, place)| place)
}

fn host(place: &str) -> &str {
    match place.strip_prefix('[') {
        Some(rest) => rest.split_once(']').map_or(rest, |(host, _)| host),
        None => place.split_once(':').map_or(place, |(host, _)| host),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
        || host.parse::<Ipv6Addr>().is_ok_and(|ip| ip.is_loopback())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_words_get_the_scheme_their_host_most_likely_has() {
        for (words, address) in [
            (" localhost:3000/a b ", Some("http://localhost:3000/a b")),
            ("localhost", Some("http://localhost")),
            ("app.localhost", Some("http://app.localhost")),
            ("192.168.1.4", Some("http://192.168.1.4")),
            ("[::1]:80", Some("http://[::1]:80")),
            ("mac.local", Some("http://mac.local")),
            ("dev:8080", Some("http://dev:8080")),
            ("example.com/a:b", Some("https://example.com/a:b")),
            ("http://example.com", Some("http://example.com")),
            ("file:///etc/passwd", Some("file:///etc/passwd")),
            ("  ", None),
        ] {
            assert_eq!(typed(words).as_deref(), address, "{words:?}");
        }
    }

    #[test]
    fn a_web_address_loads_with_what_may_not_stand_in_it_encoded() {
        for (url, loads) in [
            ("http://localhost:3000/a?b[]=c&d=%20#e", Some("http://localhost:3000/a?b[]=c&d=%20#e")),
            ("HTTP://localhost/a b/é?q=\"x\"|100%#one#two", Some("HTTP://localhost/a%20b/%C3%A9?q=%22x%22%7C100%25#one%23two")),
            ("https://example.com\\@localhost?a\\b", Some("https://example.com/@localhost?a%5Cb")),
            ("https://example.com/%é%2", Some("https://example.com/%25%C3%A9%252")),
            ("file:///etc/passwd", None),
            ("javascript:alert(1)", None),
        ] {
            assert_eq!(loadable(url).as_deref(), loads, "{url:?}");
        }
    }

    #[test]
    fn only_a_server_on_this_mac_is_loopback() {
        for url in ["http://localhost:3000/a", "HTTPS://LocalHost", "http://127.0.0.1", "http://127.1.2.3:80", "http://0.0.0.0:5173", "http://[::1]:3000/", "http://web.localhost/"] {
            assert!(is_loopback(url), "{url}");
        }
        for url in ["https://example.com/localhost", "http://localhost@example.com", "http://localhost.example.com", "http://example.com\\@localhost", "http://192.168.1.4", "ftp://localhost", "localhost:3000", "é"] {
            assert!(!is_loopback(url), "{url}");
        }
    }

    #[test]
    fn a_site_is_the_host_and_its_port() {
        assert_eq!(site("http://localhost:3000/a?b#c"), "localhost:3000");
        assert_eq!(site("https://me@example.com"), "example.com");
    }
}
