use crate::core::Event;
use crate::protocol::{CoreMessage, TabInfo};
use crate::shell::Comet;
use crate::workspace::Place;
use rune::Runtime;
use serde_json::json;
use std::time::Instant;

const TABS: usize = 6;
const ITEMS: usize = 40;
const WARMUP: usize = 10;
const RUNS: usize = 60;
const DT: f64 = 1.0 / 60.0;

fn get(s: &mut Comet, value: serde_json::Value) {
    s.receive(Event::Message(serde_json::from_value::<CoreMessage>(value).unwrap())).unwrap();
}

fn window() -> Runtime<Comet> {
    let mut s = Comet::default();
    s.receive(Event::Ready(crate::shell::local_core())).unwrap();
    get(&mut s, json!({ "type": "settings", "settings": { "appearance": { "theme": "dark", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } }));
    get(&mut s, json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp"], "models": [{ "value": "default", "label": "Default", "description": "", "efforts": [], "fast": false, "permissionModes": ["default", "auto"] }] }] }));
    let ids: Vec<String> = (0..TABS).map(|n| format!("t{n}")).collect();
    let tabs = ids.iter().map(|id| TabInfo::test(id, &format!("/code/{id}"))).collect();
    s.receive(Event::Message(CoreMessage::Tabs { tabs, active: Some(ids[0].clone()) })).unwrap();
    for id in &ids {
        let items: Vec<_> = (0..ITEMS)
            .map(|n| match n % 2 {
                0 => json!({ "type": "user", "id": format!("u{n}"), "text": format!("Question {n}: why does the login form lose its error after a retry?") }),
                _ => json!({ "type": "text", "id": format!("x{n}"), "text": format!("Answer {n}. The retry cleared the error **before** it ran.\n\n```ts\nretry()\n```"), "done": true }),
            })
            .collect();
        let rows: Vec<_> = items.iter().map(|item| json!({ "type": "item", "id": item["id"] })).collect();
        get(&mut s, json!({ "type": "thread.session", "tabId": id, "sessionId": format!("s-{id}"), "agent": "claude" }));
        get(&mut s, json!({ "type": "session.history", "tabId": id, "items": items }));
        get(&mut s, json!({ "type": "session.rows", "tabId": id, "rows": rows }));
        get(&mut s, json!({ "type": "review", "tabId": id, "scope": "thread", "files": (0..4).map(|f| json!({
            "path": format!("src/file{f}.ts"), "status": "modified", "additions": 2, "deletions": 1,
            "patch": format!("--- a/src/file{f}.ts\n+++ b/src/file{f}.ts\n@@ -1,4 +1,5 @@\n export function retry() {{\n-  setError(null)\n   send()\n+  setError(null)\n+  return true\n }}\n")
        })).collect::<Vec<_>>() }));
    }
    let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
    rt.poll = Some(crate::shell::poll);
    for _ in 0..WARMUP {
        rt.frame(DT);
    }
    rt
}

fn timed(run: impl FnOnce()) -> u128 {
    let start = Instant::now();
    run();
    start.elapsed().as_micros()
}

fn measure(rt: &mut Runtime<Comet>, mut step: impl FnMut(&mut Runtime<Comet>, usize) -> u128) -> (u128, u128) {
    for n in 0..WARMUP {
        step(rt, n);
    }
    let mut times: Vec<u128> = (0..RUNS).map(|n| step(rt, n)).collect();
    times.sort_unstable();
    (times[RUNS / 2], times[RUNS * 95 / 100])
}

#[test]
#[ignore = "a timing baseline, run by hand with --ignored --nocapture"]
fn perf_baseline() {
    let mut rt = window();
    let tab_open = measure(&mut rt, |rt, _| {
        let time = timed(|| {
            rt.update(|s, _| s.open_tab(Place::End, "/code/t0".into()));
            rt.frame(DT);
        });
        let id = rt.state.workspace.active.clone().unwrap();
        rt.update(|s, _| s.close_tab(&id).unwrap());
        rt.frame(DT);
        time
    });
    rt.update(|s, _| s.edit(|w| w.show_tab("t0")));
    rt.frame(DT);
    let tab_switch = measure(&mut rt, |rt, n| {
        let id = if n % 2 == 0 { "t1" } else { "t0" };
        timed(|| {
            rt.update(|s, _| s.edit(|w| w.show_tab(id)));
            rt.frame(DT);
        })
    });
    let pane_toggle = measure(&mut rt, |rt, _| {
        timed(|| {
            rt.update(|s, _| s.toggle_panel());
            rt.frame(DT);
        })
    });
    for (name, (median, p95)) in [("tab_open", tab_open), ("tab_switch", tab_switch), ("pane_toggle", pane_toggle)] {
        println!("{name}: median {median} µs, p95 {p95} µs");
    }
}
