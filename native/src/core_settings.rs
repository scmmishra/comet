use crate::confirm::question;
use crate::format::plural;
use crate::reply::open_link;
use crate::settings::{body, header, list, setting, title};
use crate::shell::Comet;
use crate::theme::{small_button, text as font};
use rune::{El, Tx, col, row, text};
use rune_kit::{ButtonVariant, Kit};

const STOP: &str = "core";

// Settings shows only while the core is ready. The stopped and reconnecting banners offer Start and Retry.
pub fn page(s: &Comet, k: &Kit) -> El {
    let status = s.core_status.as_ref();
    let draining = status.is_some_and(|st| st.draining);
    let active = status.map_or(0, |st| st.active_turns);
    let sections = vec![list(k, details(s, k, draining)), list(k, vec![stop_row(s, k, draining, active)])];
    col().w_full().child(header(k, "Core", "The Comet core runs your agents on this Mac. It keeps running when you close the window.")).child(body(sections))
}

fn details(s: &Comet, k: &Kit, draining: bool) -> Vec<El> {
    let mut rows = vec![value_row(k, "Status", if draining { "Stopping" } else { "Connected" }.to_owned())];
    if let Some(host) = s.core_hostname() {
        rows.push(value_row(k, "Host", host.to_owned()));
    }
    if let Some(info) = s.core_info.as_ref().filter(|i| !i.core_version.is_empty()) {
        rows.push(value_row(k, "Version", format!("v{}", info.core_version)));
    }
    // After an update, the app may run beside a core from before it, which still says the new version is out.
    if let Some(update) = s.core_status.as_ref().and_then(|status| status.update.as_ref()).filter(|update| update.version != env!("CARGO_PKG_VERSION")) {
        let url = update.url.clone();
        let view = small_button("View release").variant(ButtonVariant::Contrast).on_press(move |s: &mut Comet, tx: &mut Tx| open_link(s, &url, tx)).build(k).key("core-update");
        rows.push(setting(k, title(k, &format!("Comet {} is out", update.version)), Some("Download it from its release page. Comet does not install it for you.".into()), Some(view)));
    }
    if let Some(status) = &s.core_status {
        rows.push(value_row(k, "PID", status.pid.to_string()));
        rows.push(value_row(k, "Active turns", status.active_turns.to_string()));
        rows.push(value_row(k, "Clients", status.clients.to_string()));
    }
    rows
}

fn stop_row(s: &Comet, k: &Kit, draining: bool, active: u32) -> El {
    let button = |words: &str, variant: ButtonVariant, key: &str, press: fn(&mut Comet)| small_button(words).variant(variant).on_press(press).build(k).key(key);
    let stop_now = |words: &str, variant| button(words, variant, "core-stop-now", if active > 0 { |s| s.ask(STOP) } else { |s| s.stop_core(false) });
    let (description, buttons) = if draining {
        ("The core stops once its active turns finish.", vec![stop_now("Stop now", ButtonVariant::Danger)])
    } else if active > 0 {
        ("Stop when idle lets the active turns finish first. Stop now ends them.", vec![button("Stop when idle", ButtonVariant::Ghost, "core-stop-idle", |s| s.stop_core(true)), stop_now("Stop now", ButtonVariant::Danger)])
    } else {
        ("Agents stop running until you start the core again.", vec![stop_now("Stop Core", ButtonVariant::Ghost)])
    };
    let control = if active > 0 && s.asks(STOP) {
        question(STOP, format!("Stop the core and end {}?", plural(active as usize, "running turn")), "Stop now", |s| s.stop_core(false), k)
    } else {
        row().gap(6.0).items_center().children(buttons)
    };
    setting(k, title(k, "Stop the core"), Some(description.into()), Some(control))
}

fn value_row(k: &Kit, label: &str, value: String) -> El {
    setting(k, title(k, label), None, Some(text(value).font(font(13.0)).color(k.c.text_muted)))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, sent, settle};
    use crate::protocol::{CoreInfo, CoreStatus};
    use crate::shell::{Comet, CoreState, view};
    use rune::{Env, Runtime};
    use serde_json::json;

    fn runtime(active_turns: u32, draining: bool) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        s.core_info = Some(CoreInfo { hostname: "studio.local".into(), core_version: "0.4.2".into(), ..Default::default() });
        s.core_status = Some(CoreStatus { pid: 4242, version: "0.4.2".into(), started_at: 0.0, active_turns, clients: 1, draining, update: None });
        s.open_settings("core");
        let mut rt = Runtime::new(s, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        settle(&mut rt);
        let _ = rt.state.sent();
        rt
    }

    fn texts(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn an_idle_core_stops_now() {
        let mut rt = runtime(0, false);
        let shown = texts(&rt);
        for words in ["studio.local", "v0.4.2", "4242", "Connected", "Stop Core"] {
            assert!(shown.contains(&words.to_owned()), "missing {words}");
        }
        assert!(rt.find("core-stop-idle").is_none());
        click(&mut rt, "core-stop-now");
        let sent = sent(&rt, "core.stop");
        assert_eq!(sent.len(), 1);
        assert_ne!(sent[0]["whenIdle"], true);
    }

    #[test]
    fn a_busy_core_can_stop_when_idle() {
        let mut rt = runtime(2, false);
        assert!(texts(&rt).contains(&"Stop now".to_owned()));
        click(&mut rt, "core-stop-idle");
        let sent = sent(&rt, "core.stop");
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["whenIdle"], true);
    }

    #[test]
    fn a_draining_core_only_stops_now() {
        let rt = runtime(1, true);
        assert!(texts(&rt).contains(&"Stopping".to_owned()));
        assert!(rt.find("core-stop-idle").is_none());
        assert!(rt.find("core-stop-now").is_some());
    }
    #[test]
    fn a_newer_release_shows_with_a_link_to_its_page_until_it_is_gone() {
        let status = |update: serde_json::Value| {
            let mut status = json!({ "type": "core.status", "pid": 4242, "version": "0.4.2", "startedAt": 0.0, "activeTurns": 0, "clients": 1, "draining": false });
            if !update.is_null() {
                status["update"] = update;
            }
            message(status)
        };
        let mut rt = runtime(0, false);
        assert!(rt.find("core-update").is_none());

        get(&mut rt, status(json!({ "version": "0.5.0", "url": "https://github.com/scmmishra/comet/releases/tag/v0.5.0" })));
        assert!(texts(&rt).contains(&"Comet 0.5.0 is out".to_owned()));
        click(&mut rt, "core-update");
        assert_eq!(rt.take_url_requests(), ["https://github.com/scmmishra/comet/releases/tag/v0.5.0"]);

        get(&mut rt, status(json!({ "version": env!("CARGO_PKG_VERSION"), "url": "https://github.com/scmmishra/comet/releases/tag/v1" })));
        assert!(rt.find("core-update").is_none(), "this app is that release, beside a core from before it");

        get(&mut rt, status(json!({ "version": "0.5.0", "url": "https://github.com/scmmishra/comet/releases/tag/v0.5.0" })));
        assert!(rt.find("core-update").is_some());
        get(&mut rt, status(serde_json::Value::Null));
        assert!(rt.find("core-update").is_none());
    }
}
