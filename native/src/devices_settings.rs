use crate::protocol::{ApprovedDevice, ClientMessage, DevicesState, PairingWindow, PendingPairRequest, QrMatrix};
use crate::settings::{SPINNER, body, compact_list, header, list, section, setting, title};
use crate::shell::Comet;
use crate::theme::{medium, mono, qr_colors, small_button, text as font};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, ButtonVariant, IconButton, IconButtonVariant, Kit, Spinner, Switch, TextInput};
use rune_theme_opencode::icons as ic;

const PAIR_NAME: &str = "device-pair-name";
const RENAME_NAME: &str = "device-rename";
const QR_SIZE: f32 = 148.0;
const QUIET_ZONE: usize = 4;

#[derive(Default)]
pub struct DevicesPage {
    pub(crate) state: Option<DevicesState>,
    editing: Option<String>,
    confirm_remove: Option<String>,
    pending_id: Option<String>,
}

impl Comet {
    pub fn take_devices_state(&mut self, state: DevicesState) {
        let valid = |id: &str| state.devices.iter().any(|d| d.id == id);
        if self.settings.devices.editing.as_deref().is_some_and(|id| !valid(id)) {
            self.cancel_device_rename();
        }
        if self.settings.devices.confirm_remove.as_deref().is_some_and(|id| !valid(id)) {
            self.settings.devices.confirm_remove = None;
        }
        match state.pairing.as_ref().and_then(|p| p.pending.as_ref()) {
            Some(p) if self.settings.devices.pending_id.as_deref() != Some(p.id.as_str()) => {
                self.settings.devices.pending_id = Some(p.id.clone());
                self.settings.fields.insert(PAIR_NAME.into(), TextEdit::new(&p.name));
            }
            None => {
                self.settings.devices.pending_id = None;
                self.settings.fields.remove(PAIR_NAME);
            }
            Some(_) => {}
        }
        self.settings.devices.state = Some(state);
    }

    fn approve_pending_device(&mut self, id: String) {
        let name = self.settings.fields.get(PAIR_NAME).map(|e| e.text.trim().to_owned()).filter(|s| !s.is_empty());
        self.tell(ClientMessage::DevicesPairApprove { id, name });
    }

    fn start_device_rename(&mut self, device: &ApprovedDevice) {
        self.settings.devices.editing = Some(device.id.clone());
        self.settings.devices.confirm_remove = None;
        self.settings.fields.insert(RENAME_NAME.into(), TextEdit::new(&device.name));
    }

    fn cancel_device_rename(&mut self) {
        self.settings.devices.editing = None;
        self.settings.fields.remove(RENAME_NAME);
    }

    fn save_device_rename(&mut self, id: String) {
        let name = self.settings.fields.get(RENAME_NAME).map(|e| e.text.trim().to_owned()).unwrap_or_default();
        if !name.is_empty() {
            self.cancel_device_rename();
            self.tell(ClientMessage::DevicesRename { id, name });
        }
    }
}

pub fn page(s: &Comet, k: &Kit) -> El {
    let mut sections = Vec::new();
    match &s.settings.devices.state {
        None => sections.push(row().gap(8.0).items_center().child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k)).child(text("Reading device access…").font(font(13.0)).color(k.c.text_faint))),
        Some(state) => {
            sections.push(access_section(state, k));
            if let Some(err) = state.error.as_deref().or_else(|| state.enabled.then_some(()).and(state.tailscale.error.as_deref())) {
                sections.push(text(err.to_owned()).font(font(13.0)).color(k.c.danger.fg).wrap());
            }
            if state.enabled { sections.push(section(k, "Add a device".into(), pairing_section(s, state, k))); }
            sections.push(section(k, "Approved devices".into(), approved_section(s, state, k)));
        }
    }
    col().w_full().child(header(k, "Devices", "Reach Comet on this Mac from your other devices over Tailscale. An approved device has full control of Comet. It can run agents and commands, open terminals, read your project files and change settings.")).child(body(sections))
}

fn toggle_switch(on: bool, label: &'static str, on_toggle: impl Fn(&mut Comet) + 'static, k: &Kit) -> El {
    Switch::new(on).web().label(label).hide_label().on_toggle(on_toggle).build(k)
}

fn copy_btn(label: &'static str, help: &'static str, value: String, toast: &'static str, k: &Kit) -> El {
    IconButton::new(&ic::COPY).variant(IconButtonVariant::GhostMuted).label(label).help(help).on_press(move |s: &mut Comet, tx: &mut Tx| { tx.copy(value.clone()); s.toasts.show(toast, false); }).build(k)
}

fn name_input(edit: &TextEdit, label: &'static str, placeholder: &str, key: &'static str, on_submit: impl Fn(&mut Comet, &mut Tx) + 'static, k: &Kit) -> El {
    TextInput::new(edit).label(label).placeholder(placeholder).width(Some(220.0)).spellcheck(false).on_edit(move |s: &mut Comet| s.settings.fields.entry(key.into()).or_insert_with(|| TextEdit::new(""))).on_submit(on_submit).build(k)
}

fn access_section(state: &DevicesState, k: &Kit) -> El {
    let enabled = state.enabled;
    let mut rows = vec![setting(k, title(k, "Allow my other devices"), Some("Listen on this Mac's Tailscale address for approved devices.".into()), Some(toggle_switch(enabled, "Allow my other devices", move |s| s.tell(ClientMessage::DevicesToggle { enabled: !enabled }), k)))];
    if state.enabled {
        let awake = state.stay_awake_plugged_in;
        rows.push(setting(k, title(k, "Keep Mac awake while plugged in"), Some("Stay awake on AC power even between turns so remote devices can still connect.".into()), Some(toggle_switch(awake, "Keep Mac awake while plugged in", move |s| s.tell(ClientMessage::DevicesAwake { stay_awake_plugged_in: !awake }), k))));
        let address = display_address(state);
        let desc = match &address { Some(a) if state.listening => format!("Listening on {a}"), Some(a) => format!("Tailscale address: {a}"), None => "Waiting for a Tailscale address on this Mac.".into() };
        rows.push(setting(k, title(k, "Tailscale"), Some(desc), address.map(|a| copy_btn("Copy tailnet address", "Copy address", a, "Copied the tailnet address.", k))));
    }
    list(k, rows)
}

fn display_address(state: &DevicesState) -> Option<String> {
    state.tailscale.dns_name.as_deref().or_else(|| state.addresses.first().map(String::as_str)).or_else(|| state.tailscale.ips.first().map(String::as_str))
        .map(|h| if h.contains(':') && !h.starts_with('[') { format!("[{h}]:{}", state.port) } else { format!("{h}:{}", state.port) })
}

fn pairing_section(s: &Comet, state: &DevicesState, k: &Kit) -> El {
    let Some(pairing) = &state.pairing else {
        let add = small_button("Add a device").variant(ButtonVariant::Contrast).disabled(!state.listening).on_press(|s: &mut Comet| s.tell(ClientMessage::DevicesPairStart)).build(k);
        return list(k, vec![setting(k, title(k, "Pair a device"), Some("Open a short pairing window with a QR code and confirmation code.".into()), Some(add))]);
    };
    let mut blocks = Vec::new();
    if let Some(pending) = &pairing.pending { blocks.push(pending_card(s, pending, k)); }
    blocks.push(qr_card(pairing, k));
    col().w_full().gap(12.0).children(blocks)
}

fn qr_card(pairing: &PairingWindow, k: &Kit) -> El {
    let details = col()
        .grow(1.0).min_w(0.0).gap(10.0)
        .child(title(k, "Scan on your other device"))
        .child(text("Scan this QR code, or enter your Mac's tailnet name and pairing code. Never approve a prompt unless the confirmation codes match.").font(font(12.0)).color(k.c.text_muted).wrap())
        .child(row().gap(6.0).items_center().child(text("Pairing code:").font(font(12.0)).color(k.c.text_muted)).child(text(pairing.code.clone()).font(mono(13.0)).color(k.c.text_base)).child(copy_btn("Copy pairing code", "Copy code", pairing.code.clone(), "Copied the pairing code.", k)))
        .child(text(pairing.uri.clone()).font(mono(11.0)).color(k.c.text_faint).truncate().min_w(0.0))
        .child(row().child(small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.tell(ClientMessage::DevicesPairCancel)).build(k)));
    row().key("device-pairing-qr").w_full().gap(20.0).padding(20.0).items_center().radius(8.0).fill(k.c.layer_01).border(0.5, k.c.border_muted).child(render_qr(&pairing.qr)).child(details)
}

fn pending_card(s: &Comet, pending: &PendingPairRequest, k: &Kit) -> El {
    let edit = s.settings.fields.get(PAIR_NAME).cloned().unwrap_or_else(|| TextEdit::new(&pending.name));
    let (id_submit, id_approve, id_decline) = (pending.id.clone(), pending.id.clone(), pending.id.clone());
    let peer = match (&pending.tailscale_node, &pending.tailscale_user) {
        (Some(n), Some(u)) => format!("Tailscale peer: {n} ({u}) · {}", pending.remote_address),
        (Some(n), None) => format!("Tailscale peer: {n} · {}", pending.remote_address),
        (None, Some(u)) => format!("Tailscale user: {u} · {}", pending.remote_address),
        (None, None) => format!("Remote address: {}", pending.remote_address),
    };
    col().key(format!("device-pending-{}", pending.id)).w_full().gap(12.0).padding(20.0).radius(8.0).fill(k.c.layer_02).border(0.5, k.c.border_base)
        .child(text(format!("{} wants to connect. It will have full control of Comet on this Mac. It can run agents and commands, open terminals and read your project files.", pending.name)).font(medium(13.0)).color(k.c.text_base).wrap())
        .child(text(peer).font(font(12.0)).color(k.c.text_muted).wrap())
        .child(row().gap(8.0).items_center().child(text("Confirmation code:").font(font(12.0)).color(k.c.text_muted)).child(text(pending.confirm_code.clone()).font(mono(15.0)).color(k.c.text_base)))
        .child(
            row().gap(10.0).items_center()
                .child(name_input(&edit, "Device name", "Device name", PAIR_NAME, move |s, _| s.approve_pending_device(id_submit.clone()), k))
                .child(el().grow(1.0))
                .child(small_button("Decline").variant(ButtonVariant::Danger).on_press(move |s: &mut Comet| s.tell(ClientMessage::DevicesPairDecline { id: id_decline.clone() })).build(k))
                .child(small_button("Approve").variant(ButtonVariant::Contrast).on_press(move |s: &mut Comet| s.approve_pending_device(id_approve.clone())).build(k)),
        )
}

fn approved_section(s: &Comet, state: &DevicesState, k: &Kit) -> El {
    if state.devices.is_empty() { return text("No approved devices yet.".to_owned()).font(font(13.0)).color(k.c.text_faint); }
    compact_list(k, state.devices.iter().map(|d| device_row(s, d, k)).collect())
}

fn device_row(s: &Comet, device: &ApprovedDevice, k: &Kit) -> El {
    let page = &s.settings.devices;
    let (left, right) = if page.editing.as_deref() == Some(device.id.as_str()) {
        let edit = s.settings.fields.get(RENAME_NAME).cloned().unwrap_or_else(|| TextEdit::new(&device.name));
        let (id_a, id_b) = (device.id.clone(), device.id.clone());
        let left = name_input(&edit, "Rename device", &device.name, RENAME_NAME, move |s, _| s.save_device_rename(id_a.clone()), k);
        let right = row().gap(4.0).items_center()
            .child(small_button("Save").variant(ButtonVariant::Contrast).on_press(move |s: &mut Comet| s.save_device_rename(id_b.clone())).build(k))
            .child(small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.cancel_device_rename()).build(k));
        (left, right)
    } else {
        let mut head = row().gap(8.0).items_center().child(text(device.name.clone()).font(medium(13.0)).color(k.c.text_base));
        if device.connected { head = head.child(Badge::new("Connected").variant(BadgeVariant::Accent).build(k)); }
        let left = col().grow(1.0).min_w(0.0).gap(2.0).child(head).child(text(device_subtitle(device, crate::format::now_ms())).font(font(12.0)).color(k.c.text_muted).truncate().min_w(0.0));
        let right = if page.confirm_remove.as_deref() == Some(device.id.as_str()) {
            let id = device.id.clone();
            row().gap(4.0).items_center()
                .child(text(format!("Remove {}?", device.name)).font(font(12.0)).color(k.c.text_muted).pr(4.0))
                .child(small_button("Remove").variant(ButtonVariant::Danger).on_press(move |s: &mut Comet| s.tell(ClientMessage::DevicesRemove { id: id.clone() })).build(k))
                .child(small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.settings.devices.confirm_remove = None).build(k))
        } else {
            let (dev, remove_id) = (device.clone(), device.id.clone());
            row().gap(0.0).items_center()
                .child(IconButton::new(&ic::EDIT).variant(IconButtonVariant::GhostMuted).label(format!("Rename {}", device.name)).help("Rename").on_press(move |s: &mut Comet| s.start_device_rename(&dev)).build(k).group_opacity(0.0, 1.0))
                .child(IconButton::new(&ic::TRASH).variant(IconButtonVariant::GhostDanger).label(format!("Remove {}", device.name)).help("Remove").on_press(move |s: &mut Comet| { s.settings.devices.editing = None; s.settings.devices.confirm_remove = Some(remove_id.clone()); }).build(k).group_opacity(0.0, 1.0))
        };
        (left, right)
    };
    row().key(format!("device-{}", device.id)).w_full().min_h(44.0).py(8.0).pl(14.0).pr(8.0).gap(12.0).items_center().hover_group().hover(k.c.hover).child(left).child(right)
}

fn device_subtitle(device: &ApprovedDevice, now_ms: f64) -> String {
    let mut parts: Vec<String> = [&device.tailscale_node, &device.tailscale_user].into_iter().flatten().cloned().collect();
    if !device.connected {
        parts.push(match device.last_seen_at { Some(at) => format!("Last seen {}", crate::format::ago(at, now_ms)), None => "Never connected".into() });
    }
    if parts.is_empty() { "Approved device".into() } else { parts.join(" · ") }
}

// Merge adjacent dark modules on each row into spans so a QR code builds with a few hundred rect elements.
fn render_qr(qr: &QrMatrix) -> El {
    let (bg, fg) = qr_colors();
    if qr.size == 0 || qr.modules.len() != qr.size * qr.size { return el().size(QR_SIZE, QR_SIZE).radius(8.0).fill(bg); }
    let cell = QR_SIZE / ((qr.size + QUIET_ZONE * 2) as f32);
    let inner = cell * (qr.size as f32);
    let rows: Vec<El> = qr.modules.as_bytes().chunks_exact(qr.size).map(|row_bytes| {
        let spans: Vec<El> = row_bytes.chunk_by(|a, b| (*a == b'1') == (*b == b'1')).map(|run| {
            let span = el().w((run.len() as f32) * cell).h(cell);
            if run[0] == b'1' { span.fill(fg) } else { span }
        }).collect();
        row().w(inner).h(cell).children(spans)
    }).collect();
    col().key("qr-matrix").size(QR_SIZE, QR_SIZE).radius(8.0).fill(bg).padding(cell * (QUIET_ZONE as f32)).children(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TailscaleStatus};
    use serde_json::json;

    fn dev(id: &str, name: &str, node: Option<&str>, user: Option<&str>, last_seen_at: Option<f64>, connected: bool) -> ApprovedDevice {
        ApprovedDevice { id: id.into(), name: name.into(), tailscale_node: node.map(str::to_owned), tailscale_user: user.map(str::to_owned), added_at: 1000.0, last_seen_at, connected }
    }

    fn sample_state() -> DevicesState {
        DevicesState {
            enabled: true, stay_awake_plugged_in: false, listening: true, port: 7420, addresses: vec!["100.88.1.9".into()],
            tailscale: TailscaleStatus { available: true, dns_name: Some("mac.tailnet.ts.net".into()), ips: vec!["100.88.1.9".into()], error: None },
            devices: vec![dev("d1", "iPhone", Some("iphone.tailnet.ts.net"), Some("me@example.com"), Some(2000.0), true), dev("d2", "iPad", None, None, None, false)],
            pairing: Some(PairingWindow {
                code: "AB23-CD45".into(), uri: "comet://pair?host=mac.tailnet.ts.net&port=7420&code=AB23-CD45".into(),
                qr: QrMatrix { size: 4, modules: "1100101001010011".into() }, expires_at: 10_000.0,
                pending: Some(PendingPairRequest {
                    id: "p1".into(), name: "iPhone 17".into(), confirm_code: "123 456".into(),
                    tailscale_node: Some("iphone.tailnet.ts.net".into()), tailscale_user: Some("me@example.com".into()), remote_address: "100.88.1.15".into(), expires_at: 9_000.0,
                }),
            }),
            error: None,
        }
    }

    fn render_texts(state: DevicesState) -> Vec<String> {
        let mut s = Comet::default();
        s.open_settings("devices");
        s.status = crate::shell::CoreState::Ready;
        s.receive(Event::Message(CoreMessage::DevicesState { state })).unwrap();
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn renders_pairing_confirmation_warning_and_connected_devices() {
        let texts = render_texts(sample_state());
        assert!(texts.iter().any(|t| t == "Devices"));
        assert!(texts.iter().any(|t| t.contains("will have full control of Comet on this Mac")));
        for expected in ["123 456", "AB23-CD45", "Connected"] { assert!(texts.iter().any(|t| t == expected)); }
    }

    #[test]
    fn emits_approve_rename_and_remove_messages_and_clears_stale_pending_field() {
        let mut s = Comet::default();
        s.open_settings("devices"); s.sent(); s.take_devices_state(sample_state());
        assert_eq!(s.settings.fields[PAIR_NAME].text, "iPhone 17");
        s.settings.fields.insert(PAIR_NAME.into(), TextEdit::new("Pocket Phone"));
        s.approve_pending_device("p1".into());
        assert_eq!(s.sent(), vec![json!({ "type": "devices.pair.approve", "id": "p1", "name": "Pocket Phone" })]);

        let d = sample_state().devices[0].clone();
        s.start_device_rename(&d);
        s.settings.fields.insert(RENAME_NAME.into(), TextEdit::new("Work Phone"));
        s.save_device_rename("d1".into());
        assert_eq!(s.sent(), vec![json!({ "type": "devices.rename", "id": "d1", "name": "Work Phone" })]);

        let mut cleared = sample_state();
        cleared.pairing = None; cleared.devices.pop();
        s.settings.devices.confirm_remove = Some("d2".into());
        s.take_devices_state(cleared);
        assert!(!s.settings.fields.contains_key(PAIR_NAME));
        assert!(s.settings.devices.confirm_remove.is_none());
    }

    #[test]
    fn resync_clears_stale_devices_state_and_refetches_when_page_is_open() {
        let ready = || crate::protocol::CoreInfo { protocol: 1, min_protocol: 1, max_protocol: 1, core_version: "0.7.1".into(), ..Default::default() };
        let mut s = Comet::default();
        s.receive(Event::Ready(ready())).unwrap();
        s.open_settings("devices"); s.take_devices_state(sample_state()); s.sent();
        s.receive(Event::Reconnecting { reason: "restarting".into(), attempt: 1 }).unwrap();
        s.receive(Event::Ready(ready())).unwrap();
        assert!(s.settings.devices.state.is_none());
        assert!(s.sent().iter().any(|m| m["type"] == "devices.get"));
    }

    #[test]
    fn formats_offline_last_seen_age_against_given_clock() {
        assert_eq!(device_subtitle(&dev("d1", "iPhone", None, None, Some(1_000_000.0), false), 1_300_000.0), "Last seen 5m");
    }

    #[test]
    fn disabled_and_error_states_render_appropriate_sections() {
        let mut off = sample_state();
        off.enabled = false; off.listening = false; off.pairing = None; off.devices.clear();
        let texts = render_texts(off);
        assert!(!texts.iter().any(|t| t == "Keep Mac awake while plugged in"));
        assert!(!texts.iter().any(|t| t == "Add a device"));
        assert!(texts.iter().any(|t| t == "No approved devices yet."));

        let mut errored = sample_state();
        errored.listening = false; errored.pairing = None; errored.error = Some("Tailscale is not logged in.".into());
        let texts2 = render_texts(errored);
        assert!(texts2.iter().any(|t| t == "Tailscale is not logged in."));
        assert!(texts2.iter().any(|t| t == "Add a device"));
    }

    #[test]
    fn resolves_display_address_precedence_and_device_subtitle_variants() {
        let mut state = sample_state();
        assert_eq!(display_address(&state).as_deref(), Some("mac.tailnet.ts.net:7420"));
        state.tailscale.dns_name = None;
        assert_eq!(display_address(&state).as_deref(), Some("100.88.1.9:7420"));
        state.addresses.clear(); state.tailscale.ips = vec!["fd7a:115c:a1e0::1".into()];
        assert_eq!(display_address(&state).as_deref(), Some("[fd7a:115c:a1e0::1]:7420"));
        state.tailscale.ips.clear();
        assert_eq!(display_address(&state), None);

        assert_eq!(device_subtitle(&dev("d", "A", None, None, None, true), 100.0), "Approved device");
        assert_eq!(device_subtitle(&dev("d", "B", Some("b.ts.net"), Some("u@x"), None, false), 100.0), "b.ts.net · u@x · Never connected");
    }

    #[test]
    fn preserves_pair_name_edits_for_same_pending_resets_for_new_and_ignores_blank_renames() {
        let mut s = Comet::default();
        s.open_settings("devices"); s.take_devices_state(sample_state());
        s.settings.fields.insert(PAIR_NAME.into(), TextEdit::new("Custom User Input"));

        let mut same = sample_state();
        same.pairing.as_mut().unwrap().pending.as_mut().unwrap().name = "Updated Peer Name".into();
        s.take_devices_state(same);
        assert_eq!(s.settings.fields[PAIR_NAME].text, "Custom User Input");

        let mut next = sample_state();
        let p = next.pairing.as_mut().unwrap().pending.as_mut().unwrap();
        p.id = "p2".into(); p.name = "Second Device".into();
        s.take_devices_state(next);
        assert_eq!(s.settings.fields[PAIR_NAME].text, "Second Device");

        let dev1 = sample_state().devices[0].clone();
        s.settings.devices.confirm_remove = Some(dev1.id.clone());
        s.start_device_rename(&dev1);
        assert!(s.settings.devices.confirm_remove.is_none());
        s.sent();
        s.settings.fields.insert(RENAME_NAME.into(), TextEdit::new("   "));
        s.save_device_rename(dev1.id.clone());
        assert!(s.sent().is_empty());
        assert_eq!(s.settings.devices.editing.as_deref(), Some("d1"));

        let mut without_d1 = sample_state();
        without_d1.devices.remove(0);
        s.take_devices_state(without_d1);
        assert!(s.settings.devices.editing.is_none());
        assert!(!s.settings.fields.contains_key(RENAME_NAME));

        let _ = render_qr(&QrMatrix { size: 0, modules: String::new() });
        let _ = render_qr(&QrMatrix { size: 5, modules: "101".into() });
    }
}
