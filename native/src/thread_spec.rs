//! Replays the cases of `protocol/spec/thread`, whose format `core/test/spec/thread-spec.test.ts` describes.

#![cfg(test)]

use crate::keyboard::tests::{click, get, message, press, settle, type_words, window};
use crate::shell::Comet;
use rune::{ElementInfo, Key, Runtime};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

/// What the app sends for its own window, not for the thread.
const WINDOW: [&str; 1] = ["tabs.save"];
const MESSAGE: [(&str, &str); 2] = [("fork", "Fork from this message"), ("rewind", "Rewind to this message")];
const PERMISSION: [(&str, &str); 2] = [("allow-session", "Always allow this session"), ("cancel", "Cancel and stop the turn")];
const SKIP: &str = "Dismiss question without answering";
const REVIEW: &str = "Open diff";

type Offers = BTreeMap<String, Vec<String>>;

fn open(case: &Value) -> Runtime<Comet> {
    let mut rt = window();
    let agent = json!({ "id": "claude", "name": "Claude Code", "state": "ready", "features": case["features"], "models": [] });
    get(&mut rt, message(json!({ "type": "agents", "agents": [agent] })));
    get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": case["items"], "rows": case["rows"] })));
    let status = &case["status"];
    gets(&mut rt, &json!({ "kind": "status", "busy": status["busy"], "canStop": status["canStop"] }));
    let _ = rt.state.sent();
    rt
}

fn gets(rt: &mut Runtime<Comet>, event: &Value) {
    get(rt, message(json!({ "type": "session.event", "tabId": "t", "event": event })));
    // An answered request shows its answer for a moment before the next one comes.
    (0..4).for_each(|_| settle(rt));
}

fn buttons(rt: &Runtime<Comet>, within: &str) -> Vec<ElementInfo> {
    rt.elements().into_iter().filter(|e| e.path.contains(within) && !e.disabled && !e.exiting).collect()
}

fn row(id: &str) -> String {
    format!("/thread-t/rows/{id}/")
}

fn labelled(rt: &Runtime<Comet>, within: &str, label: &str) -> Option<ElementInfo> {
    buttons(rt, within).into_iter().find(|e| e.role == "button" && (e.label.as_deref() == Some(label) || e.accessible_name.as_deref() == Some(label)))
}

fn press_on(rt: &mut Runtime<Comet>, button: Option<ElementInfo>) {
    let [x, y, w, h] = button.expect("the button shows").rect;
    rt.pointer_move(x + w / 2.0, y + h / 2.0);
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    settle(rt);
}

fn options(item: &Value) -> impl Iterator<Item = &str> {
    item["parts"].as_array().into_iter().flatten().flat_map(|part| part["options"].as_array().into_iter().flatten().filter_map(Value::as_str))
}

fn offers(rt: &mut Runtime<Comet>, items: &[Value]) -> Offers {
    let mut all = Offers::new();
    for item in items {
        let id = item["id"].as_str().unwrap();
        let mut offered: Vec<String> = match item["type"].as_str().unwrap() {
            "user" => MESSAGE.iter().filter(|(_, label)| labelled(rt, &row(id), label).is_some()).map(|(action, _)| (*action).to_owned()).collect(),
            "changes" => labelled(rt, &row(id), REVIEW).map(|_| "review".to_owned()).into_iter().collect(),
            "visual" => options(item).filter(|option| labelled(rt, &row(id), option).is_some()).map(str::to_owned).collect(),
            "permission" => permission_offers(rt, item["requestId"].as_str().unwrap()),
            "question" if item["questions"].as_array().unwrap().iter().any(|q| rt.elements().iter().any(|e| e.text.as_deref() == q["question"].as_str())) => {
                let answers = rt.find("option-0").map(|_| "answer".to_owned());
                answers.into_iter().chain(labelled(rt, "", SKIP).map(|_| "skip".to_owned())).collect()
            }
            _ => Vec::new(),
        };
        if !offered.is_empty() {
            offered.sort();
            all.insert(id.to_owned(), offered);
        }
    }
    all
}

fn permission_offers(rt: &mut Runtime<Comet>, request: &str) -> Vec<String> {
    let within = format!("/approval-{request}/");
    if buttons(rt, &within).is_empty() {
        return Vec::new();
    }
    let keys = ["allow", "decline"].into_iter().filter(|key| buttons(rt, &within).iter().any(|e| e.key.as_deref() == Some(key))).map(str::to_owned);
    let mut offered: Vec<String> = keys.collect();
    click(rt, "approval-more");
    offered.extend(PERMISSION.iter().filter(|(_, label)| rt.elements().iter().any(|e| e.text.as_deref() == Some(label))).map(|(action, _)| (*action).to_owned()));
    press(rt, Key::Escape);
    offered
}

fn act(rt: &mut Runtime<Comet>, item: &Value, action: &str, with: &Value) {
    let within = row(item["id"].as_str().unwrap());
    match item["type"].as_str().unwrap() {
        "user" => {
            let (_, label) = MESSAGE.iter().find(|(name, _)| *name == action).unwrap();
            press_on(rt, labelled(rt, &within, label));
            if action == "rewind" {
                press_on(rt, labelled(rt, crate::rewind::QUESTION, "Rewind"));
            }
        }
        "changes" => press_on(rt, labelled(rt, &within, REVIEW)),
        "visual" => press_on(rt, labelled(rt, &within, action)),
        "permission" => match PERMISSION.iter().find(|(name, _)| *name == action) {
            Some((_, label)) => {
                click(rt, "approval-more");
                let item = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(label));
                press_on(rt, item);
            }
            None => click(rt, action),
        },
        "question" if action == "skip" => press_on(rt, labelled(rt, "", SKIP)),
        "question" => item["questions"].as_array().unwrap().iter().zip(with.as_array().unwrap()).for_each(|(question, inputs)| answer(rt, question, inputs)),
        kind => panic!("{kind} has no action"),
    }
}

fn answer(rt: &mut Runtime<Comet>, question: &Value, inputs: &Value) {
    let inputs = inputs.as_array().unwrap();
    for input in inputs {
        match (input["pick"].as_str(), input["type"].as_str()) {
            (Some(label), _) => {
                let at = question["options"].as_array().unwrap().iter().position(|option| option["label"] == label).unwrap();
                click(rt, &format!("option-{at}"));
            }
            (_, Some(words)) => {
                click(rt, "composer-input");
                type_words(rt, words);
            }
            _ => panic!("a pick or words"),
        }
    }
    // One pick is the whole answer when the question takes one.
    if question["multiSelect"] == true || inputs.last().unwrap()["pick"].is_null() {
        click(rt, "answer");
    }
}

fn sent(rt: &Runtime<Comet>) -> Vec<Value> {
    let mut messages: Vec<Value> = rt.state.sent().into_iter().filter(|m| !WINDOW.contains(&m["type"].as_str().unwrap())).collect();
    for own in ["reqId", "clientId"] {
        messages.iter_mut().for_each(|m| drop(m.as_object_mut().unwrap().remove(own)));
    }
    messages
}

#[test]
fn the_mac_offers_and_sends_what_the_spec_says() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/spec/thread");
    let mut wrong = Vec::new();
    for file in std::fs::read_dir(dir).unwrap() {
        let path = file.unwrap().path();
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        let case: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let items = case["items"].as_array().unwrap();
        let mut rt = open(&case);
        for step in case["steps"].as_array().unwrap() {
            if let Some(expected) = step.get("offers") {
                let mut expected: Offers = serde_json::from_value(expected.clone()).unwrap();
                expected.values_mut().for_each(|actions| actions.sort());
                let offered = offers(&mut rt, items);
                if offered != expected {
                    wrong.push(format!("{name}: offers {offered:?}, not {expected:?}"));
                }
            } else if let Some(event) = step.get("gets") {
                gets(&mut rt, event);
            } else {
                let (action, on) = (step["do"].as_str().unwrap(), &step["on"]);
                act(&mut rt, items.iter().find(|item| item["id"] == *on).unwrap(), action, &step["with"]);
                let sent = Value::Array(sent(&rt));
                if sent != step["sends"] {
                    wrong.push(format!("{name}: {action} on {on} sends {sent}, not {}", step["sends"]));
                }
            }
        }
    }
    wrong.sort();
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}
