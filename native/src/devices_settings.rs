use crate::protocol::{ApprovedDevice, ClientMessage, DevicesState, PairingWindow, PendingPairRequest, QrMatrix};
use crate::settings::{SPINNER, body, compact_list, header, list, section, setting, title};
use crate::shell::Comet;
use crate::theme::{qr_colors, small_button};
use rune::{El, TextEdit, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, ButtonVariant, IconButton, IconButtonVariant, Kit, Spinner, Switch, TextInput};
use rune_theme_opencode::icons as ic;

const PAIR_NAME: &str = "device-pair-name";
const RENAME_NAME: &str = "device-rename";
const DEVICE_ROW: f32 = 44.0;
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
            self.settings.devices.editing = None;
            self.settings.fields.remove(RENAME_NAME);
        }
        if self.settings.devices.confirm_remove.as_deref().is_some_and(|id| !valid(id)) {
            self.settings.devices.confirm_remove = None;
        }
        match state.pairing.as_ref().and_then(|p| p.pending.as_ref()) {
            Some(pending) if self.settings.devices.pending_id.as_deref() != Some(pending.id.as_str()) => {
                self.settings.devices.pending_id = Some(pending.id.clone());
                self.settings.fields.insert(PAIR_NAME.into(), TextEdit::new(&pending.name));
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
        if name.is_empty() {
            return;
        }
        self.cancel_device_rename();
        self.tell(ClientMessage::DevicesRename { id, name });
    }
}

pub fn page(s: &Comet, k: &Kit) -> El {
    let page = &s.settings.devices;
    let mut sections = Vec::new();
    match &page.state {
        None => sections.push(
            row()
                .gap(8.0)
                .items_center()
                .child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k))
                .child(text("Reading device access…").font(crate::theme::text(13.0)).color(k.c.text_faint)),
        ),
        Some(state) => {
            sections.push(access_section(state, k));
            if let Some(err) = state.error.as_deref().or_else(|| state.enabled.then_some(()).and(state.tailscale.error.as_deref())) {
                sections.push(text(err.to_owned()).font(crate::theme::text(13.0)).color(k.c.danger.fg).wrap());
            }
            if state.enabled {
                sections.push(section(k, "Add a device".into(), pairing_section(s, state, k)));
            }
            sections.push(section(k, "Approved devices".into(), approved_section(s, state, k)));
        }
    }
    col()
        .w_full()
        .child(header(k, "Devices", "Reach this Mac's Comet core from your other devices over Tailscale. Approved devices can run agents on this Mac."))
        .child(body(sections))
}

fn access_section(state: &DevicesState, k: &Kit) -> El {
    let enabled = state.enabled;
    let mut rows = vec![setting(
        k,
        title(k, "Allow my other devices"),
        Some("Listen on this Mac's Tailscale address for approved devices.".into()),
        Some(Switch::new(enabled).web().label("Allow my other devices").hide_label().on_toggle(move |s: &mut Comet| s.tell(ClientMessage::DevicesToggle { enabled: !enabled })).build(k)),
    )];
    if state.enabled {
        let awake = state.stay_awake_plugged_in;
        rows.push(setting(
            k,
            title(k, "Keep Mac awake while plugged in"),
            Some("Stay awake on AC power even between turns so remote devices can still connect.".into()),
            Some(
                Switch::new(awake)
                    .web()
                    .label("Keep Mac awake while plugged in")
                    .hide_label()
                    .on_toggle(move |s: &mut Comet| s.tell(ClientMessage::DevicesAwake { stay_awake_plugged_in: !awake }))
                    .build(k),
            ),
        ));
        let address = display_address(state);
        let desc = match &address {
            Some(addr) if state.listening => format!("Listening on {addr}"),
            Some(addr) => format!("Tailscale address: {addr}"),
            None => "Waiting for a Tailscale address on this Mac.".into(),
        };
        let copy = address.map(|addr| {
            IconButton::new(&ic::COPY)
                .variant(IconButtonVariant::GhostMuted)
                .label("Copy tailnet address")
                .help("Copy address")
                .on_press_tx(move |s: &mut Comet, tx| {
                    tx.copy(addr.clone());
                    s.toasts.show("Copied the tailnet address.", false);
                })
                .build(k)
        });
        rows.push(setting(k, title(k, "Tailscale"), Some(desc), copy));
    }
    list(k, rows)
}

fn display_address(state: &DevicesState) -> Option<String> {
    state
        .tailscale
        .dns_name
        .as_deref()
        .or_else(|| state.addresses.first().map(String::as_str))
        .or_else(|| state.tailscale.ips.first().map(String::as_str))
        .map(|host| {
            if host.contains(':') && !host.starts_with('[') {
                format!("[{host}]:{}", state.port)
            } else {
                format!("{host}:{}", state.port)
            }
        })
}

fn pairing_section(s: &Comet, state: &DevicesState, k: &Kit) -> El {
    let Some(pairing) = &state.pairing else {
        let add = small_button("Add a device").variant(ButtonVariant::Contrast).disabled(!state.listening).on_press(|s: &mut Comet| s.tell(ClientMessage::DevicesPairStart)).build(k);
        return list(k, vec![setting(k, title(k, "Pair a device"), Some("Open a short pairing window with a QR code and confirmation code.".into()), Some(add))]);
    };
    let mut blocks = Vec::new();
    if let Some(pending) = &pairing.pending {
        blocks.push(pending_card(s, pending, k));
    }
    blocks.push(qr_card(pairing, k));
    col().w_full().gap(12.0).children(blocks)
}

fn qr_card(pairing: &PairingWindow, k: &Kit) -> El {
    let code = pairing.code.clone();
    let copy_code = IconButton::new(&ic::COPY)
        .variant(IconButtonVariant::GhostMuted)
        .label("Copy pairing code")
        .help("Copy code")
        .on_press_tx(move |s: &mut Comet, tx| {
            tx.copy(code.clone());
            s.toasts.show("Copied the pairing code.", false);
        })
        .build(k);
    let cancel = small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.tell(ClientMessage::DevicesPairCancel)).build(k);
    let details = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(10.0)
        .child(title(k, "Scan on your other device"))
        .child(text("Scan this QR code, or enter your Mac's tailnet name and pairing code. Never approve a prompt unless the confirmation codes match.").font(crate::theme::text(12.0)).color(k.c.text_muted).wrap())
        .child(
            row()
                .gap(6.0)
                .items_center()
                .child(text("Pairing code:").font(crate::theme::text(12.0)).color(k.c.text_muted))
                .child(text(pairing.code.clone()).font(crate::theme::mono(13.0)).color(k.c.text_base))
                .child(copy_code),
        )
        .child(text(pairing.uri.clone()).font(crate::theme::mono(11.0)).color(k.c.text_faint).truncate().min_w(0.0))
        .child(row().child(cancel));
    row()
        .key("device-pairing-qr")
        .w_full()
        .gap(20.0)
        .padding(20.0)
        .items_center()
        .radius(8.0)
        .fill(k.c.layer_01)
        .border(0.5, k.c.border_muted)
        .child(render_qr(&pairing.qr))
        .child(details)
}

fn pending_card(s: &Comet, pending: &PendingPairRequest, k: &Kit) -> El {
    let edit = s.settings.fields.get(PAIR_NAME).cloned().unwrap_or_else(|| TextEdit::new(&pending.name));
    let approve_id = pending.id.clone();
    let approve_submit = pending.id.clone();
    let decline_id = pending.id.clone();
    let name_input = TextInput::new(&edit)
        .label("Device name")
        .placeholder("Device name")
        .width(Some(220.0))
        .spellcheck(false)
        .on_edit(|s: &mut Comet| s.settings.fields.entry(PAIR_NAME.into()).or_insert_with(|| TextEdit::new("")))
        .on_submit(move |s: &mut Comet, _| s.approve_pending_device(approve_submit.clone()))
        .build(k);
    let peer = match (&pending.tailscale_node, &pending.tailscale_user) {
        (Some(node), Some(user)) => format!("Tailscale peer: {node} ({user}) · {}", pending.remote_address),
        (Some(node), None) => format!("Tailscale peer: {node} · {}", pending.remote_address),
        (None, Some(user)) => format!("Tailscale user: {user} · {}", pending.remote_address),
        (None, None) => format!("Remote address: {}", pending.remote_address),
    };
    let approve = small_button("Approve").variant(ButtonVariant::Contrast).on_press(move |s: &mut Comet| s.approve_pending_device(approve_id.clone())).build(k);
    let decline = small_button("Decline").variant(ButtonVariant::Danger).on_press(move |s: &mut Comet| s.tell(ClientMessage::DevicesPairDecline { id: decline_id.clone() })).build(k);
    col()
        .key(format!("device-pending-{}", pending.id))
        .w_full()
        .gap(12.0)
        .padding(20.0)
        .radius(8.0)
        .fill(k.c.layer_02)
        .border(0.5, k.c.border_base)
        .child(text(format!("{} wants to connect. It will be able to run agents on this Mac.", pending.name)).font(crate::theme::medium(13.0)).color(k.c.text_base).wrap())
        .child(text(peer).font(crate::theme::text(12.0)).color(k.c.text_muted).wrap())
        .child(
            row()
                .gap(8.0)
                .items_center()
                .child(text("Confirmation code:").font(crate::theme::text(12.0)).color(k.c.text_muted))
                .child(text(pending.confirm_code.clone()).font(crate::theme::mono(15.0)).color(k.c.text_base)),
        )
        .child(row().gap(10.0).items_center().child(name_input).child(el().grow(1.0)).child(decline).child(approve))
}

fn approved_section(s: &Comet, state: &DevicesState, k: &Kit) -> El {
    if state.devices.is_empty() {
        return text("No approved devices yet.".to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint);
    }
    compact_list(k, state.devices.iter().map(|d| device_row(s, d, k)).collect())
}

fn device_row(s: &Comet, device: &ApprovedDevice, k: &Kit) -> El {
    let page = &s.settings.devices;
    let subtitle = device_subtitle(device, crate::format::now_ms());
    let left = if page.editing.as_deref() == Some(device.id.as_str()) {
        let edit = s.settings.fields.get(RENAME_NAME).cloned().unwrap_or_else(|| TextEdit::new(&device.name));
        let save_id = device.id.clone();
        TextInput::new(&edit)
            .label("Rename device")
            .placeholder(&device.name)
            .width(Some(220.0))
            .spellcheck(false)
            .on_edit(|s: &mut Comet| s.settings.fields.entry(RENAME_NAME.into()).or_insert_with(|| TextEdit::new("")))
            .on_submit(move |s: &mut Comet, _| s.save_device_rename(save_id.clone()))
            .build(k)
    } else {
        let mut head = row().gap(8.0).items_center().child(text(device.name.clone()).font(crate::theme::medium(13.0)).color(k.c.text_base));
        if device.connected {
            head = head.child(Badge::new("Connected").variant(BadgeVariant::Accent).build(k));
        }
        col().grow(1.0).min_w(0.0).gap(2.0).child(head).child(text(subtitle).font(crate::theme::text(12.0)).color(k.c.text_muted).truncate().min_w(0.0))
    };

    let right = if page.editing.as_deref() == Some(device.id.as_str()) {
        let id = device.id.clone();
        row()
            .gap(4.0)
            .items_center()
            .child(small_button("Save").variant(ButtonVariant::Contrast).on_press(move |s: &mut Comet| s.save_device_rename(id.clone())).build(k))
            .child(small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.cancel_device_rename()).build(k))
    } else if page.confirm_remove.as_deref() == Some(device.id.as_str()) {
        let id = device.id.clone();
        row()
            .gap(4.0)
            .items_center()
            .child(text(format!("Remove {}?", device.name)).font(crate::theme::text(12.0)).color(k.c.text_muted).pr(4.0))
            .child(small_button("Remove").variant(ButtonVariant::Danger).on_press(move |s: &mut Comet| s.tell(ClientMessage::DevicesRemove { id: id.clone() })).build(k))
            .child(small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.settings.devices.confirm_remove = None).build(k))
    } else {
        let dev = device.clone();
        let remove_id = device.id.clone();
        row()
            .gap(0.0)
            .items_center()
            .child(IconButton::new(&ic::EDIT).variant(IconButtonVariant::GhostMuted).label(format!("Rename {}", device.name)).help("Rename").on_press(move |s: &mut Comet| s.start_device_rename(&dev)).build(k).group_opacity(0.0, 1.0))
            .child(IconButton::new(&ic::TRASH).variant(IconButtonVariant::GhostDanger).label(format!("Remove {}", device.name)).help("Remove").on_press(move |s: &mut Comet| { s.settings.devices.editing = None; s.settings.devices.confirm_remove = Some(remove_id.clone()); }).build(k).group_opacity(0.0, 1.0))
    };

    row()
        .key(format!("device-{}", device.id))
        .w_full()
        .min_h(DEVICE_ROW)
        .py(8.0)
        .pl(14.0)
        .pr(8.0)
        .gap(12.0)
        .items_center()
        .hover_group()
        .hover(k.c.hover)
        .child(left)
        .child(right)
}

fn device_subtitle(device: &ApprovedDevice, now_ms: f64) -> String {
    let mut parts = Vec::new();
    if let Some(node) = &device.tailscale_node {
        parts.push(node.clone());
    }
    if let Some(user) = &device.tailscale_user {
        parts.push(user.clone());
    }
    if !device.connected {
        let seen = match device.last_seen_at {
            Some(at) => format!("Last seen {}", crate::format::ago(at, now_ms)),
            None => "Never connected".into(),
        };
        parts.push(seen);
    }
    if parts.is_empty() { "Approved device".into() } else { parts.join(" · ") }
}

// Merge adjacent dark modules on each row into spans so a QR code builds with a few hundred rect elements.
fn render_qr(qr: &QrMatrix) -> El {
    let (bg, fg) = qr_colors();
    if qr.size == 0 || qr.modules.len() != qr.size * qr.size {
        return el().size(QR_SIZE, QR_SIZE).radius(8.0).fill(bg);
    }
    let total = qr.size + QUIET_ZONE * 2;
    let cell = QR_SIZE / (total as f32);
    let pad = cell * (QUIET_ZONE as f32);
    let inner = cell * (qr.size as f32);
    let bytes = qr.modules.as_bytes();
    let mut rows = Vec::with_capacity(qr.size);
    for r in 0..qr.size {
        let base = r * qr.size;
        let mut c = 0;
        let mut spans = Vec::new();
        while c < qr.size {
            let gap_start = c;
            while c < qr.size && bytes[base + c] != b'1' {
                c += 1;
            }
            if c > gap_start {
                spans.push(el().w(((c - gap_start) as f32) * cell).h(cell));
            }
            let dark_start = c;
            while c < qr.size && bytes[base + c] == b'1' {
                c += 1;
            }
            if c > dark_start {
                spans.push(el().w(((c - dark_start) as f32) * cell).h(cell).fill(fg));
            }
        }
        rows.push(row().w(inner).h(cell).children(spans));
    }
    col().key("qr-matrix").size(QR_SIZE, QR_SIZE).radius(8.0).fill(bg).padding(pad).children(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TailscaleStatus};
    use serde_json::json;

    fn sample_state() -> DevicesState {
        DevicesState {
            enabled: true,
            stay_awake_plugged_in: false,
            listening: true,
            port: 7420,
            addresses: vec!["100.88.1.9".into()],
            tailscale: TailscaleStatus { available: true, dns_name: Some("mac.tailnet.ts.net".into()), ips: vec!["100.88.1.9".into()], error: None },
            devices: vec![
                ApprovedDevice { id: "d1".into(), name: "iPhone".into(), tailscale_node: Some("iphone.tailnet.ts.net".into()), tailscale_user: Some("me@example.com".into()), added_at: 1000.0, last_seen_at: Some(2000.0), connected: true },
                ApprovedDevice { id: "d2".into(), name: "iPad".into(), tailscale_node: None, tailscale_user: None, added_at: 1000.0, last_seen_at: None, connected: false },
            ],
            pairing: Some(PairingWindow {
                code: "AB23-CD45".into(),
                uri: "comet://pair?host=mac.tailnet.ts.net&port=7420&code=AB23-CD45".into(),
                qr: QrMatrix { size: 4, modules: "1100101001010011".into() },
                expires_at: 10_000.0,
                pending: Some(PendingPairRequest {
                    id: "p1".into(),
                    name: "iPhone 17".into(),
                    confirm_code: "123 456".into(),
                    tailscale_node: Some("iphone.tailnet.ts.net".into()),
                    tailscale_user: Some("me@example.com".into()),
                    remote_address: "100.88.1.15".into(),
                    expires_at: 9_000.0,
                }),
            }),
            error: None,
        }
    }

    #[test]
    fn renders_pairing_confirmation_warning_and_connected_devices() {
        let mut s = Comet::default();
        s.open_settings("devices");
        s.status = crate::shell::CoreState::Ready;
        s.receive(Event::Message(CoreMessage::DevicesState { state: sample_state() })).unwrap();
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(texts.iter().any(|t| t == "Devices"));
        assert!(texts.iter().any(|t| t.contains("will be able to run agents on this Mac")));
        assert!(texts.iter().any(|t| t == "123 456"));
        assert!(texts.iter().any(|t| t == "AB23-CD45"));
        assert!(texts.iter().any(|t| t == "Connected"));
    }

    #[test]
    fn emits_approve_rename_and_remove_messages_and_clears_stale_pending_field() {
        let mut s = Comet::default();
        s.open_settings("devices");
        s.sent();
        s.take_devices_state(sample_state());
        assert_eq!(s.settings.fields[PAIR_NAME].text, "iPhone 17");

        s.settings.fields.insert(PAIR_NAME.into(), TextEdit::new("Pocket Phone"));
        s.approve_pending_device("p1".into());
        assert_eq!(s.sent(), vec![json!({ "type": "devices.pair.approve", "id": "p1", "name": "Pocket Phone" })]);

        let dev = sample_state().devices[0].clone();
        s.start_device_rename(&dev);
        s.settings.fields.insert(RENAME_NAME.into(), TextEdit::new("Work Phone"));
        s.save_device_rename("d1".into());
        assert_eq!(s.sent(), vec![json!({ "type": "devices.rename", "id": "d1", "name": "Work Phone" })]);

        let mut cleared = sample_state();
        cleared.pairing = None;
        cleared.devices.pop();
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
        s.open_settings("devices");
        s.take_devices_state(sample_state());
        s.sent();
        s.receive(Event::Reconnecting { reason: "restarting".into(), attempt: 1 }).unwrap();
        s.receive(Event::Ready(ready())).unwrap();
        assert!(s.settings.devices.state.is_none());
        assert!(s.sent().iter().any(|m| m["type"] == "devices.get"));
    }

    #[test]
    fn formats_offline_last_seen_age_against_given_clock() {
        let dev = ApprovedDevice { id: "d1".into(), name: "iPhone".into(), tailscale_node: None, tailscale_user: None, added_at: 1000.0, last_seen_at: Some(1_000_000.0), connected: false };
        assert_eq!(device_subtitle(&dev, 1_300_000.0), "Last seen 5m");
    }

    #[test]
    fn disabled_and_error_states_render_appropriate_sections() {
        let mut off = sample_state();
        off.enabled = false;
        off.listening = false;
        off.pairing = None;
        off.devices.clear();
        let mut s = Comet::default();
        s.open_settings("devices");
        s.status = crate::shell::CoreState::Ready;
        s.receive(Event::Message(CoreMessage::DevicesState { state: off })).unwrap();
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(!texts.iter().any(|t| t == "Keep Mac awake while plugged in"));
        assert!(!texts.iter().any(|t| t == "Add a device"));
        assert!(texts.iter().any(|t| t == "No approved devices yet."));

        let mut errored = sample_state();
        errored.listening = false;
        errored.pairing = None;
        errored.error = Some("Tailscale is not logged in.".into());
        let mut s2 = Comet::default();
        s2.open_settings("devices");
        s2.status = crate::shell::CoreState::Ready;
        s2.receive(Event::Message(CoreMessage::DevicesState { state: errored })).unwrap();
        let mut rt2 = rune::Runtime::new(s2, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt2.frame(0.0);
        let texts2: Vec<String> = rt2.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(texts2.iter().any(|t| t == "Tailscale is not logged in."));
        assert!(texts2.iter().any(|t| t == "Add a device"));
    }

    #[test]
    fn resolves_display_address_precedence_and_device_subtitle_variants() {
        let mut state = sample_state();
        assert_eq!(display_address(&state).as_deref(), Some("mac.tailnet.ts.net:7420"));
        state.tailscale.dns_name = None;
        assert_eq!(display_address(&state).as_deref(), Some("100.88.1.9:7420"));
        state.addresses.clear();
        state.tailscale.ips = vec!["fd7a:115c:a1e0::1".into()];
        assert_eq!(display_address(&state).as_deref(), Some("[fd7a:115c:a1e0::1]:7420"));
        state.tailscale.ips.clear();
        assert_eq!(display_address(&state), None);

        let connected_plain = ApprovedDevice { id: "d".into(), name: "A".into(), tailscale_node: None, tailscale_user: None, added_at: 0.0, last_seen_at: None, connected: true };
        assert_eq!(device_subtitle(&connected_plain, 100.0), "Approved device");
        let never_seen = ApprovedDevice { id: "d".into(), name: "B".into(), tailscale_node: Some("b.ts.net".into()), tailscale_user: Some("u@x".into()), added_at: 0.0, last_seen_at: None, connected: false };
        assert_eq!(device_subtitle(&never_seen, 100.0), "b.ts.net · u@x · Never connected");
    }

    #[test]
    fn preserves_pair_name_edits_for_same_pending_resets_for_new_and_ignores_blank_renames() {
        let mut s = Comet::default();
        s.open_settings("devices");
        s.take_devices_state(sample_state());
        s.settings.fields.insert(PAIR_NAME.into(), TextEdit::new("Custom User Input"));

        // Same pending id (e.g. whois enrichment arrival) preserves user input.
        let mut same_pending = sample_state();
        same_pending.pairing.as_mut().unwrap().pending.as_mut().unwrap().name = "Updated Peer Name".into();
        s.take_devices_state(same_pending);
        assert_eq!(s.settings.fields[PAIR_NAME].text, "Custom User Input");

        // Different pending id resets PAIR_NAME to the new request's name.
        let mut next_pending = sample_state();
        let p = next_pending.pairing.as_mut().unwrap().pending.as_mut().unwrap();
        p.id = "p2".into();
        p.name = "Second Device".into();
        s.take_devices_state(next_pending);
        assert_eq!(s.settings.fields[PAIR_NAME].text, "Second Device");

        // Starting rename clears confirm_remove, and blank rename does not emit or exit edit mode.
        let dev1 = sample_state().devices[0].clone();
        s.settings.devices.confirm_remove = Some(dev1.id.clone());
        s.start_device_rename(&dev1);
        assert!(s.settings.devices.confirm_remove.is_none());
        s.sent();
        s.settings.fields.insert(RENAME_NAME.into(), TextEdit::new("   "));
        s.save_device_rename(dev1.id.clone());
        assert!(s.sent().is_empty());
        assert_eq!(s.settings.devices.editing.as_deref(), Some("d1"));

        // Disappearing edited device clears editing state and field.
        let mut without_d1 = sample_state();
        without_d1.devices.remove(0);
        s.take_devices_state(without_d1);
        assert!(s.settings.devices.editing.is_none());
        assert!(!s.settings.fields.contains_key(RENAME_NAME));

        // Malformed QR matrices render placeholder boxes without panicking.
        let _ = render_qr(&QrMatrix { size: 0, modules: String::new() });
        let _ = render_qr(&QrMatrix { size: 5, modules: "101".into() });
    }
}
