
pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn duration(ms: f64) -> String {
    let seconds = (ms / 1000.0).round().max(0.0) as u64;
    match (seconds / 3600, seconds / 60 % 60, seconds % 60) {
        (0, 0, s) => format!("{s} s"),
        (0, min, 0) => format!("{min} min"),
        (0, min, s) => format!("{min} min {s} s"),
        (h, 0, _) => format!("{h} h"),
        (h, min, _) => format!("{h} h {min} min"),
    }
}

pub fn tokens(count: f64) -> String {
    if count < 1000.0 {
        return format!("{}", count.round());
    }
    if count < 999_500.0 {
        return format!("{}k", (count / 1000.0).round());
    }
    let millions = format!("{:.1}", count / 1_000_000.0);
    format!("{}M", millions.trim_end_matches(".0"))
}

pub fn ago(time_ms: f64, now_ms: f64) -> String {
    let minutes = ((now_ms - time_ms) / 60_000.0).floor() as i64;
    if minutes < 1 {
        return "now".into();
    }
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    if hours < 24 {
        return format!("{hours}h");
    }
    let days = hours / 24;
    if days < 7 {
        return format!("{days}d");
    }
    month_day(time_ms)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MessageTime {
    Today { hour: u8, minute: u8 },
    Yesterday { hour: u8, minute: u8 },
    ThisYear { month: u8, day: u8, hour: u8, minute: u8 },
    OtherYear { year: i64, month: u8, day: u8, hour: u8, minute: u8 },
}

pub fn message_time_key(at_ms: f64, now_ms: f64) -> MessageTime {
    let offset = local_offset_s();
    let at = (at_ms / 1000.0) as i64 + offset;
    let now = (now_ms / 1000.0) as i64 + offset;
    let hour = (at.rem_euclid(86_400) / 3600) as u8;
    let minute = (at.rem_euclid(3600) / 60) as u8;
    match now.div_euclid(86_400) - at.div_euclid(86_400) {
        days if days <= 0 => MessageTime::Today { hour, minute },
        1 => MessageTime::Yesterday { hour, minute },
        _ => {
            let ((year, month, day), (this_year, ..)) = (civil_date(at), civil_date(now));
            let (month, day) = (month as u8, day as u8);
            if year == this_year {
                MessageTime::ThisYear { month, day, hour, minute }
            } else {
                MessageTime::OtherYear { year, month, day, hour, minute }
            }
        }
    }
}

pub fn message_time(at_ms: f64, now_ms: f64) -> String {
    match message_time_key(at_ms, now_ms) {
        MessageTime::Today { hour, minute } => format!("{hour:02}:{minute:02}"),
        MessageTime::Yesterday { hour, minute } => format!("yesterday at {hour:02}:{minute:02}"),
        MessageTime::ThisYear { month, day, hour, minute } => format!("{day} {} {hour:02}:{minute:02}", MONTHS[(month - 1) as usize]),
        MessageTime::OtherYear { year, month, day, hour, minute } => format!("{day} {} {year} {hour:02}:{minute:02}", MONTHS[(month - 1) as usize]),
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn month_day(time_ms: f64) -> String {
    let (_, month, day) = civil_date((time_ms / 1000.0) as i64 + local_offset_s());
    format!("{} {day}", MONTHS[(month - 1) as usize])
}

fn local_offset_s() -> i64 {
    use std::cell::Cell;
    thread_local! {
        static CACHED: Cell<(i64, i64)> = const { Cell::new((i64::MIN, 0)) };
    }
    // SAFETY: `libc::time` with null pointer only reads the current epoch second.
    let now = unsafe { libc::time(std::ptr::null_mut()) };
    let (checked, offset) = CACHED.get();
    if now.saturating_sub(checked) < 60 && checked != i64::MIN {
        return offset;
    }
    // SAFETY: localtime_r writes into the struct it is given, and reads the time it is given.
    let gmtoff = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&now, &mut tm);
        tm.tm_gmtoff
    };
    CACHED.set((now, gmtoff));
    gmtoff
}

fn civil_date(seconds: i64) -> (i64, i64, i64) {
    let z = seconds.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

pub const DAY_MS: f64 = 86_400_000.0;

pub fn iso_ms(iso: &str) -> Option<f64> {
    let (date, rest) = iso.split_once('T')?;
    let mut parts = date.split('-').map(|p| p.parse::<i64>());
    let (year, month, day) = (parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?);
    let zone_at = rest.find(['Z', '+', '-']).unwrap_or(rest.len());
    let (time, zone) = rest.split_at(zone_at);
    let mut t = time.split(':');
    let (h, m) = (t.next()?.parse::<f64>().ok()?, t.next()?.parse::<f64>().ok()?);
    let sec = t.next().map_or(Some(0.0), |s| s.parse::<f64>().ok())?;
    let offset_min = match zone {
        "" | "Z" => 0.0,
        z => {
            let sign = if z.starts_with('-') { -1.0 } else { 1.0 };
            let (oh, om) = z[1..].split_once(':').unwrap_or((&z[1..3], &z[3..]));
            sign * (oh.parse::<f64>().ok()? * 60.0 + om.parse::<f64>().unwrap_or(0.0))
        }
    };
    let days = days_from_civil(year, month, day) as f64;
    Some(((days * 86_400.0 + h * 3600.0 + m * 60.0 + sec) - offset_min * 60.0) * 1000.0)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn weekday_time(at_ms: f64) -> String {
    const DAYS: [&str; 7] = ["Thursday", "Friday", "Saturday", "Sunday", "Monday", "Tuesday", "Wednesday"];
    let local = (at_ms / 1000.0) as i64 + local_offset_s();
    format!("{} {:02}:{:02}", DAYS[local.div_euclid(86_400).rem_euclid(7) as usize], local.rem_euclid(86_400) / 3600, local.rem_euclid(3600) / 60)
}

pub fn grouped(n: f64) -> String {
    let digits = (n.round() as i64).to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub fn plural(count: usize, one: &str) -> String {
    if count == 1 { format!("1 {one}") } else { format!("{} {one}s", grouped(count as f64)) }
}

pub fn project_name(project: &str) -> &str {
    project.trim_end_matches('/').rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(project)
}

pub fn short_path_with_home(path: &str, home: Option<&str>) -> String {
    let Some(home) = home.filter(|h| !h.is_empty()) else { return path.to_owned() };
    let home = if home == "/" { home } else { home.trim_end_matches('/') };
    if path == home {
        return "~".into();
    }
    match path.strip_prefix(home) {
        Some(rest) if rest.starts_with('/') => format!("~{rest}"),
        _ => path.to_owned(),
    }
}

pub fn bare_links(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut links = Vec::new();
    let mut from = 0;
    while let Some(found) = text[from..].find("http").map(|i| from + i) {
        let rest = &text[found..];
        let starts = rest.starts_with("https://") || rest.starts_with("http://");
        let opens = text[..found].chars().next_back().is_none_or(|c| c.is_whitespace() || "([{<\"'".contains(c));
        if !(starts && opens) {
            from = found + 4;
            continue;
        }
        let mut end = found + rest.find(|c: char| c.is_whitespace() || c.is_control() || c == '<' || c == '>').unwrap_or(rest.len());
        while let Some(last) = text[found..end].chars().next_back() {
            let unopened = last == ')' && text[found..end].matches('(').count() < text[found..end].matches(')').count();
            if !(".,:;!?'\"]}".contains(last) || unopened) {
                break;
            }
            end -= last.len_utf8();
        }
        if !text[found..end].ends_with("//") {
            links.push(found..end);
        }
        from = end.max(found + 4);
    }
    links
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn links_in(text: &str) -> Vec<&str> {
        bare_links(text).into_iter().map(|r| &text[r]).collect()
    }

    #[test]
    fn finds_bare_links_and_leaves_the_punctuation_around_them() {
        let check = "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
        assert_eq!(links_in(&format!("Google asks you to verify your Google account. Verify it, then send again.\n{check}")), [check]);
        assert_eq!(links_in("See https://example.com/a. Or (http://example.com/b), or <https://example.com/c>."), ["https://example.com/a", "http://example.com/b", "https://example.com/c"]);
        assert_eq!(links_in("https://en.wikipedia.org/wiki/Rust_(language)"), ["https://en.wikipedia.org/wiki/Rust_(language)"]);
        assert_eq!(links_in("\"https://example.com/q?a=1\","), ["https://example.com/q?a=1"]);
        for text in ["no link", "xhttps://example.com", "https://", "httpx://a", "ftp://example.com", "Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED"] {
            assert!(bare_links(text).is_empty(), "{text}");
        }
    }

    #[test]
    fn short_path_puts_a_tilde_only_for_the_home_folder_and_inside_it() {
        let home = Some("/Users/bob");
        assert_eq!(short_path_with_home("/Users/bob", home), "~");
        assert_eq!(short_path_with_home("/Users/bob/a/b", home), "~/a/b");
        assert_eq!(short_path_with_home("/Users/bob2/x", home), "/Users/bob2/x");
        assert_eq!(short_path_with_home("/Users/bob/a/b", None), "/Users/bob/a/b");
        assert_eq!(short_path_with_home("/Users/bob/a/b", Some("")), "/Users/bob/a/b");
        assert_eq!(short_path_with_home("/Users/bob/a", Some("/Users/bob/")), "~/a");
        assert_eq!(short_path_with_home("/Users/bob", Some("/Users/bob/")), "~");
        assert_eq!(short_path_with_home("/srv", Some("/")), "/srv");
        assert_eq!(short_path_with_home("/", Some("/")), "~");
    }

    #[test]
    fn one_line_joins_lines_with_single_spaces() {
        assert_eq!(one_line("Hi David,\n\n  We need the logs.\r\n"), "Hi David, We need the logs.");
    }

    #[test]
    fn words_as_the_app_writes_them() {
        assert_eq!(duration(44_600.0), "45 s");
        assert_eq!(duration(120_000.0), "2 min");
        assert_eq!(duration(125_000.0), "2 min 5 s");
        assert_eq!(duration(3_599_400.0), "59 min 59 s");
        assert_eq!(duration(3_599_600.0), "1 h");
        assert_eq!(duration(7_477_000.0), "2 h 4 min");
        assert_eq!(tokens(820.0), "820");
        assert_eq!(tokens(32_400.0), "32k");
        assert_eq!(tokens(1_000_000.0), "1M");
        assert_eq!(tokens(1_230_000.0), "1.2M");
        assert_eq!(plural(1, "changed file"), "1 changed file");
        assert_eq!(plural(3, "changed file"), "3 changed files");
        assert_eq!(plural(1284, "tool use"), "1,284 tool uses");
        assert_eq!(project_name("/Users/me/code/web/"), "web");
        assert_eq!(ago(0.0, 30_000.0), "now");
        assert_eq!(ago(0.0, 5.0 * 60_000.0), "5m");
        assert_eq!(ago(0.0, 3.0 * 3_600_000.0), "3h");
        assert_eq!(ago(0.0, 2.0 * 86_400_000.0), "2d");
        assert_eq!(civil_date(1_700_000_000), (2023, 11, 14));
        assert_eq!(iso_ms("2023-11-14T22:13:20.000Z"), Some(1_700_000_000_000.0));
        assert_eq!(iso_ms("2023-11-15T03:43:20+05:30"), Some(1_700_000_000_000.0));
        assert_eq!(grouped(1234567.0), "1,234,567");
        let noon = 1_700_000_000_000.0 - (1_700_000_000 + local_offset_s()).rem_euclid(86_400) as f64 * 1000.0 + 12.0 * 3_600_000.0;
        assert_eq!(message_time(noon, noon + 60_000.0), "12:00");
        assert_eq!(message_time(noon, noon + 86_400_000.0), "yesterday at 12:00");
        let (year, _, day) = civil_date((noon / 1000.0) as i64 + local_offset_s());
        assert_eq!(message_time(noon, noon + 3.0 * 86_400_000.0), format!("{day} Nov 12:00"));
        assert_eq!(message_time(noon, noon + 400.0 * 86_400_000.0), format!("{day} Nov {year} 12:00"));
        assert_eq!(message_time_key(noon, noon + 10_000.0), message_time_key(noon, noon + 60_000.0));
        assert_ne!(message_time_key(noon, noon + 60_000.0), message_time_key(noon, noon + 86_400_000.0));
        assert_ne!(message_time_key(noon, noon + 3.0 * 86_400_000.0), message_time_key(noon, noon + 400.0 * 86_400_000.0));
    }
}
