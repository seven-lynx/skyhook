// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! The Skyhook desktop shell — a view and a supervisor, nothing more.
//!
//! `desktop/server.js` is a real Node child process, so `better-sqlite3` keeps a
//! Node ABI and this crate never links it. What the shell owes that child is a
//! short list: start it with a data root, read the one JSON line it announces,
//! point the window at that URL, and kill it when the app goes away.
//!
//! Two conventions come from the sidecar's own contract and are not obvious here:
//!
//! * The handshake is the first stdout line that parses as JSON, not the first
//!   line — `startServer()` prints a human banner before it (`api-server.js:537-539`).
//! * Nothing is stored twice. The URL, the root and the child handle live in one
//!   `Session`, because a window reload must reuse the running server and Quit
//!   must leave no `node` behind at the `.app-session.lock`.
//!
//! The shell is also the scheduler on Windows: the sidecar's child ticks the due
//! set while the app runs (`desktop/schedule.js`), so there is no systemd unit and
//! no registered OS task. The only thing Windows is told is where the exe lives —
//! the *Start with Windows* check item, a per-user `Run` entry the autostart plugin
//! writes and reads back, so the menu holds no second copy of that fact.
//!
//! Updates belong to the shell for the same reason the schedule does: it owns the
//! window the user closed and the process Windows can replace. `check_updates` asks
//! the endpoint in `tauri.conf.json` once per launch, behind a flag the menu writes,
//! and the plugin verifies the signature before the installer ever sees the bytes.
//! The launch check takes what it finds — the toggle is the consent there — while a
//! menu click offers the release first and installs only on *Update now*.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::menu::{
    AboutMetadata, CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu,
};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::UpdaterExt;

// The OS CSPRNG, declared by hand.
//
// `windows` is in the lock file only as a tauri dependency, and reaching into it
// for one function would pin an API surface that is not ours. `bcrypt.lib` ships
// with the Windows SDK the MSVC build already needs, and a null algorithm handle
// plus this flag is the documented "use the system-preferred generator" form.
// (A doc comment is not used here: rustdoc does not document `extern` blocks, and
// `cargo build` warns about it.)
#[cfg(windows)]
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        algorithm: *mut std::ffi::c_void,
        buffer: *mut u8,
        length: u32,
        flags: u32,
    ) -> i32;
}

/// The token this launch shares with the sidecar and the window (DC7).
///
/// 32 bytes from the OS, hex-encoded once: the sidecar gets it as
/// `SKYHOOK_REMOTE_TOKEN` and the window as `window.__SKYHOOK_DESKTOP__`. It is
/// never written to disk — a per-launch secret has nothing to store.
fn launch_token() -> String {
    let mut bytes = [0u8; 32];

    #[cfg(windows)]
    {
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        // SAFETY: `bytes` is 32 writable bytes, the length matches, and a null
        // algorithm handle is what the flag above is defined to accept.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        // No token is not a degraded mode — the window would be locked out of its
        // own server — so this fails loudly rather than quietly.
        assert_eq!(status, 0, "BCryptGenRandom failed with status {status:#x}");
    }

    #[cfg(not(windows))]
    {
        std::fs::File::open("/dev/urandom")
            .and_then(|mut source| source.read_exact(&mut bytes))
            .expect("no OS entropy source at /dev/urandom");
    }

    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The handshake `desktop/server.js` prints on its own line.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidecarInfo {
    base_url: String,
    port: u16,
    root: String,
}

/// Everything the shell knows about the session it supervises.
#[derive(Default)]
struct Session {
    child: Mutex<Option<CommandChild>>,
    base_url: Mutex<Option<String>>,
    root: Mutex<Option<PathBuf>>,
    token: Mutex<Option<String>>,
}

impl Session {
    fn base_url(&self) -> Option<String> {
        self.base_url.lock().ok().and_then(|url| url.clone())
    }

    fn root(&self) -> Option<PathBuf> {
        self.root.lock().ok().and_then(|root| root.clone())
    }

    fn token(&self) -> Option<String> {
        self.token.lock().ok().and_then(|token| token.clone())
    }
}

/// Replace one of the session's slots, ignoring a poisoned lock.
///
/// Every slot is only ever replaced wholesale — the token at launch, the child and the
/// URL when the handshake lands — so a panic elsewhere in the shell must not turn a
/// poisoned mutex into a second, unrelated failure. This is also why the writes are a
/// `match` on the lock rather than an `if let`: the guard's temporary has to be dropped
/// inside the statement, or the borrow outlives the `State` it came from.
fn remember<T>(slot: &Mutex<Option<T>>, value: T) {
    match slot.lock() {
        Ok(mut guard) => *guard = Some(value),
        Err(poisoned) => *poisoned.into_inner() = Some(value),
    }
}

/// A path the child can actually open.
///
/// `resource_dir()` and `app_data_dir()` are derived from `current_exe()`, which on
/// Windows is a verbatim path (`\\?\C:\…`). The OS accepts it; Node 20 does not — a
/// verbatim entry script fails in `resolveMainPath` with `EISDIR: lstat 'C:'`, which is
/// how the first installed build refused to start. The prefix is stripped rather than
/// canonicalized away, because `canonicalize` is what adds it.
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    path.to_path_buf()
}

/// The script to run, from the bundle when it shipped one and from the checkout
/// that built this binary until then.
///
/// The installed tree is the repository's own layout under `app/` — the sidecar imports
/// `src/interfaces/app-session.js`, which imports the server, so the installer carries the
/// application rather than a script (`scripts/stage-desktop-app.mjs`).
fn sidecar_script(app: &AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let packaged = dir.join("app").join("desktop").join("server.js");
        if packaged.exists() {
            return plain_path(&packaged);
        }
    }
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../desktop/server.js"))
}

/// The runtime an installed build ships: the pinned `node.exe`, renamed to
/// `skyhook-sidecar.exe` by Tauri's `externalBin` and installed beside the app's own
/// executable. Absent in a checkout, which is the only place `node` from `PATH` is
/// used at all (DC6, DC11).
fn bundled_runtime() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let exe = dir.join(format!("skyhook-sidecar{}", std::env::consts::EXE_SUFFIX));
    exe.exists().then_some(exe)
}

/// The version the packaged app tree was staged from, when the installer shipped one.
///
/// `scripts/stage-desktop-app.mjs` writes it into `SIDECAR-RUNTIME.json` beside the runtime
/// that staged the tree, and the tree is the only packaged thing with no version next to it
/// (#84). Every way this reads nothing — a checkout with no `app/` folder, an installer from
/// before the key existed, a tree somebody unpacked by hand — is `None`, which says "not
/// known", never "wrong": an advisory stamp must not turn a working install into a warning.
fn staged_app_version(app: &AppHandle) -> Option<String> {
    let dir = app.path().resource_dir().ok()?;
    let file = plain_path(&dir)
        .join("app")
        .join("SIDECAR-RUNTIME.json");
    let text = fs::read_to_string(&file).ok()?;
    let stamp: Value = serde_json::from_str(&text).ok()?;
    stamp.get("skyhook")?.as_str().map(str::to_string)
}

/// Start the sidecar and wait for its handshake line.
///
/// A development build runs the machine's `node` on the checkout's script; an installed
/// build runs the pinned `node.exe` the bundle shipped beside its exe as an `externalBin`
/// (`desktop/sidecar.json`, `scripts/fetch-sidecar.mjs`). `--root` is passed because the
/// sidecar resolves every config path against its working directory
/// (`src/config.js:134,149-151`) — without it an installed build would write
/// `.skyhook/` next to its own exe instead of under `%APPDATA%`. `SKYHOOK_REMOTE_TOKEN`
/// is set here, so the one credential the window holds is also the one this server
/// accepts (`src/core/remote.js`, `acceptedTokens`).
async fn spawn_sidecar(app: &AppHandle, token: &str) -> Result<(CommandChild, SidecarInfo), String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("no app data directory: {err}"))?;
    let root = plain_path(&root);
    fs::create_dir_all(&root).map_err(|err| format!("cannot create {}: {err}", root.display()))?;

    let script = sidecar_script(app);
    let runtime = bundled_runtime();

    // An update that replaced the shell but not the app tree beside it still serves — the
    // sidecar is a Node child either way — so a mismatch is said and the launch continues
    // (#84, D3). Exiting here would turn an install that works into one that starts nothing,
    // which is the worse of the two failures and the one the user cannot diagnose.
    let current = app.package_info().version.to_string();
    if let Some(staged) = staged_app_version(app).filter(|staged| staged != &current) {
        note_half_install(app, &current, &staged);
    }

    // An installed copy may only run the runtime it shipped (DC6): no sidecar beside the
    // exe in a release build is a broken install, not an invitation to use the user's Node.
    if runtime.is_none() && !cfg!(debug_assertions) {
        return Err("the bundled runtime is missing beside the app (desktop/sidecar.json)".into());
    }

    let builder = match &runtime {
        Some(exe) => app.shell().command(exe.to_string_lossy().into_owned()),
        None => app.shell().command("node"),
    };
    // Which runtime and which script, in the app's own log: an installed build's only
    // audit trail for the ABI it runs (DC6), and the first line to read when a sidecar
    // refuses to start.
    eprintln!(
        "sidecar: launching {} {}",
        runtime
            .as_ref()
            .map(|exe| exe.display().to_string())
            .unwrap_or_else(|| "node (PATH)".to_string()),
        script.display()
    );
    let (mut events, child) = builder
        .args([
            script.to_string_lossy().into_owned(),
            "--root".to_string(),
            root.to_string_lossy().into_owned(),
            "--watch-stdin".to_string(),
        ])
        .env("SKYHOOK_REMOTE_TOKEN", token)
        .spawn()
        .map_err(|err| format!("cannot start the sidecar ({}): {err}", script.display()))?;

    // Chunks are not lines: the banner and the handshake can arrive split across
    // reads, and a handshake cut in half must still be parsed whole.
    let mut pending = String::new();
    while let Some(event) = events.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                pending.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(newline) = pending.find('\n') {
                    let line = pending[..newline].trim().to_string();
                    pending.drain(..=newline);
                    if !line.starts_with('{') {
                        continue; // the server's human banner (api-server.js:537-539)
                    }
                    if let Ok(info) = serde_json::from_str::<SidecarInfo>(&line) {
                        return Ok((child, info));
                    }
                }
            }
            CommandEvent::Stderr(bytes) => {
                eprintln!("sidecar: {}", String::from_utf8_lossy(&bytes).trim_end());
            }
            CommandEvent::Terminated(payload) => {
                return Err(format!(
                    "the sidecar stopped before it announced a URL (exit code {:?})",
                    payload.code
                ));
            }
            _ => {}
        }
    }
    Err("the sidecar closed its output before it announced a URL".into())
}

/// One HTTP request to our own sidecar, over plain TCP.
///
/// The target is always the loopback URL the child just printed, and the other
/// end is this process's own child, so TLS, redirects and keep-alive are all
/// noise — an HTTP client crate would be a dependency for nothing. `token` is
/// where D5's per-launch bearer secret arrives.
fn request(
    base_url: &str,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
) -> Result<String, String> {
    let authority = base_url
        .strip_prefix("http://")
        .ok_or_else(|| format!("not a loopback http URL: {base_url}"))?;
    let mut stream =
        TcpStream::connect(authority).map_err(|err| format!("connect {authority}: {err}"))?;
    let auth = token
        .map(|secret| format!("Authorization: Bearer {secret}\r\n"))
        .unwrap_or_default();
    let message = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n{auth}\r\n{body}",
        body.as_bytes().len()
    );
    stream
        .write_all(message.as_bytes())
        .map_err(|err| format!("write {path}: {err}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|err| format!("read {path}: {err}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, response_body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| format!("{path}: truncated response"))?;
    if !head.starts_with("HTTP/1.1 2") && !head.starts_with("HTTP/1.0 2") {
        let status = head.lines().next().unwrap_or("HTTP/1.1 ?").trim();
        return Err(format!("{path}: {status}"));
    }
    Ok(response_body.to_string())
}

/// Menu action *Run due now* — the same two calls the GUI makes.
///
/// `/api/due` applies the cadence rules server-side (`api-server.js:178`), so the
/// shell keeps no second copy of `CADENCE_MS`; `/api/run` then starts them.
fn run_due(base_url: &str, token: Option<&str>) -> Result<usize, String> {
    let raw = request(base_url, "GET", "/api/due", token, "")?;
    let due: Value = serde_json::from_str(&raw).map_err(|err| format!("/api/due: {err}"))?;
    let sources: Vec<String> = due
        .as_array()
        .ok_or_else(|| "/api/due: expected a list".to_string())?
        .iter()
        .filter_map(|row| row.get("source").and_then(Value::as_str).map(str::to_string))
        .collect();
    if sources.is_empty() {
        return Ok(0);
    }
    let body = json!({ "sources": sources }).to_string();
    request(base_url, "POST", "/api/run", token, &body)?;
    Ok(sources.len())
}

/// Menu action *Run all scheduled seeders* — every source the user asked to keep running.
///
/// `/api/due` answers "what is due now"; this is the wider set, so it asks `/api/seeders` for the
/// rows whose cadence is `scheduled` and starts them. `/api/run` reports a source already in
/// flight instead of refusing the batch (`api-server.js:261-292`), so the count returned here is
/// what the server actually started, not what was asked for.
fn run_all(base_url: &str, token: Option<&str>) -> Result<usize, String> {
    let raw = request(base_url, "GET", "/api/seeders?limit=5000", token, "")?;
    let rows: Value =
        serde_json::from_str(&raw).map_err(|err| format!("/api/seeders: {err}"))?;
    let sources: Vec<String> = rows
        .as_array()
        .ok_or_else(|| "/api/seeders: expected a list".to_string())?
        .iter()
        .filter(|row| row.get("scheduled").and_then(Value::as_bool) == Some(true))
        .filter_map(|row| row.get("source").and_then(Value::as_str).map(str::to_string))
        .collect();
    if sources.is_empty() {
        return Ok(0);
    }
    let body = json!({ "sources": sources }).to_string();
    let reply = request(base_url, "POST", "/api/run", token, &body)?;
    let started = serde_json::from_str::<Value>(&reply).unwrap_or(Value::Null);
    Ok(started
        .get("started")
        .and_then(Value::as_array)
        .map_or(0, Vec::len))
}

/// The newest log file under `<root>/.skyhook/logs`, for *Open latest log*.
fn latest_log(root: &Path) -> Option<PathBuf> {
    fs::read_dir(root.join(".skyhook").join("logs"))
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "log"))
        .max_by_key(|entry| entry.metadata().and_then(|meta| meta.modified()).ok())
        .map(|entry| entry.path())
}

/// Hand a path to the OS — the verb *Open data folder* has always used.
fn open_path(app: &AppHandle, path: PathBuf, label: &str) {
    if let Err(err) = app.opener().open_path(path.to_string_lossy(), None::<String>) {
        eprintln!("{label}: {err}");
    }
}

/// Open a directory the sidecar owns, creating it when nothing has been written there yet.
///
/// `.skyhook/staged` and `.skyhook/trash` only exist once something has been staged or pruned, and
/// an item that fails on a fresh install because the folder it names has never been written is
/// still the folder it names — so the folder is made, not refused.
fn open_dir(app: &AppHandle, dir: PathBuf, label: &str) {
    if let Err(err) = fs::create_dir_all(&dir) {
        eprintln!("{label}: {err}");
        return;
    }
    open_path(app, dir, label);
}

/// Send the window to one of the renderer's own hash routes.
///
/// The hash is the same verb the rail uses, so the shell reimplements no screen: a hash the
/// renderer does not know falls back to its dashboard there. The window is raised first, because a
/// menu item — or a tray item — is reached from a window that may be behind another app.
fn send_to(app: &AppHandle, hash: &str, label: &str) {
    match app.get_webview_window("main") {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            if let Err(err) = window.eval(format!("location.hash = '{hash}';")) {
                eprintln!("{label}: {err}");
            }
        }
        None => eprintln!("{label}: no window yet"),
    }
}

/// Fire a POST at the sidecar from a worker thread and log the answer.
///
/// `/api/push` answers only when the whole staged set has been written, and a menu click runs on
/// the window's own thread — so a verb that can take a minute is sent off it rather than freezing
/// the window it was clicked in. The reply is trimmed: `/api/push` returns a per-row result, and
/// this is a log line, not a report.
fn post_in_background(app: &AppHandle, path: &'static str, label: &'static str, body: &'static str) {
    let handle = app.clone();
    std::thread::spawn(move || {
        let session = handle.state::<Session>();
        let Some(base) = session.base_url() else {
            eprintln!("{label}: no session yet");
            return;
        };
        match request(&base, "POST", path, session.token().as_deref(), body) {
            Ok(raw) => {
                let short: String = raw.trim().chars().take(200).collect();
                eprintln!("{label}: {short}");
            }
            Err(err) => eprintln!("{label}: {err}"),
        }
    });
}

/// Where *check for updates automatically* is kept, beside the sidecar's data root.
///
/// A file rather than a plugin store: the shell is its only writer and its only reader, the
/// flag is one boolean, and `app_data_dir()` is the directory the sidecar gets as `--root` —
/// so *Open data folder* shows it. An absent file means the check is on, which is what a
/// fresh install expects and why the default needs no file at all.
fn updates_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(plain_path(&dir).join("updates.json"))
}

/// Whether the launch check may run.
///
/// Unreadable or malformed reads as `true`: the flag exists so an air-gapped box can opt out,
/// not so a corrupt file can make the feature look broken.
fn check_on_launch_enabled(app: &AppHandle) -> bool {
    let Some(file) = updates_file(app) else {
        return true;
    };
    let Ok(raw) = fs::read_to_string(&file) else {
        return true;
    };
    let parsed: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    parsed
        .get("checkOnLaunch")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// Write the flag, creating the data directory on the first toggle.
fn set_check_on_launch(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let file = updates_file(app).ok_or_else(|| "no app data directory".to_string())?;
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|err| format!("{}: {err}", dir.display()))?;
    }
    let body = json!({ "checkOnLaunch": enabled }).to_string() + "\n";
    fs::write(&file, body).map_err(|err| format!("{}: {err}", file.display()))
}

/// Where the last update attempt is recorded, beside the flag it obeys.
///
/// `updates.json` is the switch; this is the story. It exists because the shell cannot say
/// it any other way: a release build is `windows_subsystem = "windows"` (line 2), so an
/// `eprintln!` here goes to a handle nobody holds — and the plugin ends the process as soon
/// as the installer is spawned, which is why the "installed" line an `eprintln!` would print
/// is unreachable (`tauri-plugin-updater`, `Update::install_inner`). A file in the data
/// folder is the surface that is left, and *Open data folder* already opens it.
fn update_status_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(plain_path(&dir).join("update.status.json"))
}

/// Record one step of an update, and say it on stderr as well.
///
/// One file rewritten per step, not an append-only log: the question a person has is what
/// happened *last* ("failed: 404 from the endpoint"), and a record that grows without bound
/// on a box nobody looks at is a leak. `phase` is one of `checking`, `available`,
/// `up-to-date`, `downloading`, `installing`, `failed`, `half-install`; `to` is the version
/// on offer — the tree's own version, in the last case, which is the one that disagrees
/// with this shell.
fn note_update(app: &AppHandle, phase: &str, from: &str, to: Option<&str>, message: &str) {
    eprintln!("update[{phase}]: {message}");
    let Some(file) = update_status_file(app) else {
        return;
    };
    if let Some(dir) = file.parent() {
        if let Err(err) = fs::create_dir_all(dir) {
            eprintln!("update: {}: {err}", dir.display());
            return;
        }
    }
    let body = json!({
        "at": iso8601(SystemTime::now()),
        "phase": phase,
        "from": from,
        "to": to,
        "message": message,
    })
    .to_string()
        + "\n";
    if let Err(err) = fs::write(&file, body) {
        eprintln!("update: {}: {err}", file.display());
    }
}

/// Say when this shell and the app tree it runs came from different versions (#84).
///
/// A half-install is the one failure the update story cannot see on its own: *About* reads the
/// shell, `up-to-date` compares the shell, and the window is rendered from a tree nobody
/// checked — so an NSIS copy that kept a file in use (`app\` in place, `skyhook.exe`
/// replaced) reads as a finished update. This records the phase and answers in the same
/// notice window a failed update uses; `spawn_sidecar` starts the sidecar regardless (D3),
/// because an old dashboard is still a dashboard and a dead icon explains nothing.
fn note_half_install(app: &AppHandle, current: &str, staged: &str) {
    let message = format!("the app files are {staged} and this shell is {current}");
    note_update(app, "half-install", current, Some(staged), &message);
    open_notice(
        app,
        "The app files did not update with Skyhook",
        &format!(
            "This Skyhook is {current}, and the application it runs is {staged}.\n\n\
             The app still starts, so nothing is lost — but a fix or a new command may be \
             missing from the window, because the dashboard is drawn by the older tree.\n\n\
             Running the current installer from the release page replaces both halves."
        ),
    );
}

/// `2026-11-29T13:41:07Z` from a clock reading — no crate for six lines of arithmetic.
///
/// The civil-date conversion is Howard Hinnant's `civil_from_days`, exact for every date
/// this program will ever see and needing no leap-second table (UTC, whole seconds).
fn iso8601(now: SystemTime) -> String {
    let Ok(since) = now.duration_since(UNIX_EPOCH) else {
        return "unknown".to_string();
    };
    let secs = since.as_secs() as i64;
    let rest = secs.rem_euclid(86_400);
    let (hour, minute, second) = (rest / 3_600, (rest % 3_600) / 60, rest % 60);

    let z = secs.div_euclid(86_400) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// What the status file says while the installer has the floor.
const INSTALL_MESSAGE: &str = "the installer is running; the app restarts itself when it finishes";

/// The hook the plugin runs immediately before it hands over to the installer.
///
/// It is the last moment this process is alive — `download_and_install` spawns the
/// installer and calls `process::exit` in the same call — so the *install* can only be
/// written down here, with the version the launch found. The sidecar dies first and
/// unconditionally: the installer replaces the app's own exe, and a child still holding
/// `.app-session.lock` would refuse the next launch.
fn before_exit(app: &AppHandle, pending: &Mutex<Option<String>>) {
    let target = pending.lock().ok().and_then(|slot| (*slot).clone());
    if let Some(version) = target {
        note_update(
            app,
            "installing",
            env!("CARGO_PKG_VERSION"),
            Some(&version),
            INSTALL_MESSAGE,
        );
    }
    kill_sidecar(app);
}

/// What a check is for — the one thing that decides whether it may install on its own.
///
/// The launch check and the offer's own click both end at `download_and_install`; the
/// question (*Check for updates now*) must not, or the window the click just opened would be
/// closed by the same click that asked for it. That is the whole difference, and it is an
/// enum rather than a bool so the launch/ask distinction cannot be lost at a call site.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CheckMode {
    /// The launch check: silent, and it takes whatever the channel publishes.
    Launch,
    /// A menu click: answers in a window and offers the release instead of taking it.
    Ask,
    /// The offer's *Update now*: the same check, and this time the installer gets it.
    Install,
}

impl CheckMode {
    /// Whether this check owes the person an answer in a window.
    fn answers_in_a_window(self) -> bool {
        self != CheckMode::Launch
    }
}

/// Ask the configured endpoint for a newer release, and take it if there is one.
///
/// The plugin verifies the minisign signature against the public key compiled into the app
/// before anything reaches the installer; `requireSignedVersion` makes the signature's own
/// comment the authority on which version it belongs to, so a crafted manifest cannot pair a
/// newer number with an older signed artifact.
///
/// This is `installMode: "passive"`: the download runs while the app is up and Windows takes
/// over unattended. Windows quits the app to install, so `on_before_exit` kills the sidecar
/// first — otherwise the next launch finds a child the installer orphaned still holding
/// `.app-session.lock`.
///
/// `mode` decides how far one check goes. `Launch` is silent and installs; `Ask` records the
/// version it found and draws the offer, downloading nothing; `Install` is the offer's own
/// click, and does what the launch check does. A launch check that finds nothing leaves the
/// status file alone; an asked one answers in a window either way.
fn check_updates(app: &AppHandle, mode: CheckMode) {
    let manual = mode.answers_in_a_window();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let current = handle.package_info().version.to_string();
        let from = current.as_str();
        note_update(&handle, "checking", from, None, "asking the release channel");

        // Shared with the exit hook, which the plugin calls while `check` is still to
        // return: the version on offer is the one fact the hook cannot learn on its own.
        let pending: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let hook = {
            let app = handle.clone();
            let pending = pending.clone();
            move || before_exit(&app, &pending)
        };
        let updater = match handle.updater_builder().on_before_exit(hook).build() {
            Ok(updater) => updater,
            Err(err) => {
                note_update(&handle, "failed", from, None, &format!("cannot build the updater: {err}"));
                if manual {
                    open_notice(&handle, "Update check failed", &err.to_string());
                }
                return;
            }
        };
        let update = match updater.check().await {
            Ok(Some(update)) => update,
            Ok(None) => {
                note_update(&handle, "up-to-date", from, None, "no newer release is published");
                if manual {
                    open_notice(
                        &handle,
                        "Skyhook is up to date",
                        &format!("{current} is the newest published release."),
                    );
                }
                return;
            }
            Err(err) => {
                note_update(&handle, "failed", from, None, &format!("check failed: {err}"));
                if manual {
                    open_notice(
                        &handle,
                        "Update check failed",
                        &format!("The release channel could not be read:\n\n{err}"),
                    );
                }
                return;
            }
        };
        let version = update.version.clone();
        // The question ends here: the release is recorded and offered, and the plugin's own
        // exit hook stays armed for the click that follows. Nothing is downloaded, so the
        // offer can stay open for as long as the person takes to read it — and `Later`
        // leaving `available` in the record is what makes the next check ask again.
        if mode == CheckMode::Ask {
            note_update(
                &handle,
                "available",
                from,
                Some(&version),
                "a newer release is published; nothing is installed until Update now is clicked",
            );
            open_update_prompt(&handle, &current, &version);
            return;
        }
        if let Ok(mut slot) = pending.lock() {
            *slot = Some(version.clone());
        }
        note_update(
            &handle,
            "downloading",
            from,
            Some(&version),
            "downloading and verifying the installer",
        );
        if manual {
            open_notice(
                &handle,
                &format!("Installing update {version}"),
                &format!(
                    "{current} -> {version}\n\nDownloading and verifying the installer. \
                     Windows takes over when it is done, and the app restarts itself."
                ),
            );
        }
        // On Windows the app is gone before this returns: the process exits as soon as the
        // installer is spawned, which is what `before_exit` records.
        match update.download_and_install(|_, _| {}, || {}).await {
            Ok(()) => note_update(&handle, "installing", from, Some(&version), INSTALL_MESSAGE),
            Err(err) => {
                note_update(
                    &handle,
                    "failed",
                    from,
                    Some(&version),
                    &format!("download failed: {err}"),
                );
                if manual {
                    open_notice(
                        &handle,
                        "Update failed",
                        &format!("{version} could not be installed:\n\n{err}"),
                    );
                }
            }
        }
    });
}

/// Answer a menu click in a window, because the shell has nowhere else to say it.
///
/// The launch check stays silent (`docs/desktop.md`), so this is only reached from
/// *Check for updates now* and from a failure the person asked about. The page carries a
/// sentence and no control, so every navigation such a window never makes is allowed.
fn open_notice(app: &AppHandle, heading: &str, body: &str) {
    open_update_window(app, heading, text_page(heading, body), |_| true);
}

/// Build the notice window on the main thread, with the page and the navigation rule given.
///
/// A window is not the updater task's to make, hence `run_on_main_thread`. The label is
/// `update` so it never collides with the dashboard's `main`, and a second click replaces
/// the notice already open rather than failing on a label that exists.
///
/// `allow` is how an interactive page answers back. The window is a `data:` document: it is
/// granted no IPC (`capabilities/default.json`) and this shell registers no command for it to
/// call, so a link is the only channel out of it — and returning `false` cancels the
/// navigation before any request leaves the machine.
fn open_update_window(
    app: &AppHandle,
    heading: &str,
    page: String,
    allow: impl Fn(&Url) -> bool + Send + 'static,
) {
    let Some(url) = Url::parse(&page).ok() else {
        eprintln!("update: cannot build the notice page");
        return;
    };
    let handle = app.clone();
    let title = heading.to_string();
    let queued = app.run_on_main_thread(move || {
        if let Some(existing) = handle.get_webview_window("update") {
            let _ = existing.close();
        }
        match WebviewWindowBuilder::new(&handle, "update", WebviewUrl::External(url))
            .title(&title)
            .inner_size(560.0, 340.0)
            .resizable(false)
            .on_navigation(allow)
            .build()
        {
            Ok(window) => {
                let _ = window.set_focus();
            }
            Err(err) => eprintln!("update: {err}"),
        }
    });
    if let Err(err) = queued {
        eprintln!("update: {err}");
    }
}

/// Offer the release a manual check found — and install it only on the click.
///
/// This is the one difference between the two ways in: the launch check already had its
/// consent in the flag, so it installs what it finds, while a person who asked from the menu
/// gets to see the version and the two ways out. `docs/desktop.md` says *Update now* is what
/// starts the download, and `test/desktop-guard.test.mjs` guards exactly that wiring.
fn open_update_prompt(app: &AppHandle, current: &str, version: &str) {
    let heading = format!("Update {version} available");
    open_update_window(app, &heading, offer_page(current, version), offer_navigation(app));
}

/// Where the offer's own links go — and the one place a click becomes an install.
///
/// `on_navigation` answers whether the navigation may proceed, so `false` here is the cancel:
/// `OFFER_HOST` is reserved (RFC 2606) and never resolves, and the request is never made
/// because this runs first. The window closes before anything else — an install replaces this
/// process's own exe, and a notice left behind would be the last thing on screen — and only
/// the install path does more than close; `/later` is the same close with no install, which is
/// what leaves the `available` record standing for the next check.
fn offer_navigation(app: &AppHandle) -> impl Fn(&Url) -> bool + Send + 'static {
    let handle = app.clone();
    move |url: &Url| {
        if url.host_str() != Some(OFFER_HOST) {
            return true;
        }
        if let Some(window) = handle.get_webview_window("update") {
            let _ = window.close();
        }
        if url.path() == OFFER_INSTALL {
            check_updates(&handle, CheckMode::Install);
        }
        false
    }
}

/// The dashboard: the sidecar's own origin, so every call is same-origin.
///
/// The injected flag is the renderer half of the handshake (`src/gui/app.js`,
/// `desktopToken`): `api()` adds `Authorization` only when it exists, so a browser
/// session is untouched. It runs before any page script and again on reload, and
/// `serde_json` escapes the token rather than pasting it raw.
fn open_dashboard(app: &AppHandle, base_url: &str, token: &str) -> Result<(), String> {
    let url = Url::parse(base_url).map_err(|err| format!("bad sidecar URL {base_url}: {err}"))?;
    let script = format!(
        "window.__SKYHOOK_DESKTOP__ = {};",
        json!({ "token": token })
    );
    // The window belongs to one origin — the sidecar's — so a link out of it is handed
    // to the system browser and the navigation cancelled. A stray href can then never
    // strand the app on a page with no way back, and a same-origin reload or hash route
    // passes untouched, which is how the renderer already moves between its screens.
    // The comparison is scheme + host + defaulted port rather than a string prefix,
    // so `http://127.0.0.1:41730` cannot pass for the session on `:4173`.
    let home_scheme = url.scheme().to_string();
    let home_host = url.host_str().map(str::to_string);
    let home_port = url.port_or_known_default();
    let opener = app.clone();
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Skyhook")
        .inner_size(1440.0, 900.0)
        .min_inner_size(720.0, 520.0)
        .initialization_script(script.as_str())
        .on_navigation(move |target| {
            let at_home = target.scheme() == home_scheme.as_str()
                && target.host_str() == home_host.as_deref()
                && target.port_or_known_default() == home_port;
            if at_home {
                return true;
            }
            if matches!(target.scheme(), "http" | "https") {
                if let Err(err) = opener.opener().open_url(target.as_str(), None::<String>) {
                    eprintln!("open link: {err}");
                }
            }
            false
        });
    // On Windows the default window icon is read from the exe's own resource, and the taskbar keeps
    // whatever bitmap it drew for this window's identity first. Setting the icon on the builder puts
    // a fresh handle on the window at creation instead of leaving it to the shell, which is what a
    // replaced `icon.ico` needs in order to actually appear.
    if let Some(icon) = app.default_window_icon().cloned() {
        window = window.icon(icon).map_err(|err| err.to_string())?;
    }
    window.build().map_err(|err| err.to_string())?;
    Ok(())
}

/// The origin the offer's own links name, so that a click can be recognised and cancelled.
///
/// `.invalid` is reserved (RFC 2606) and never resolves; nothing is requested for it, because
/// `offer_navigation` cancels the navigation first. `OFFER_INSTALL` is the button that
/// installs — `/later` closes the window and is not a constant here, because nothing in Rust
/// reads the path, only the page that writes it.
const OFFER_HOST: &str = "skyhook.invalid";
const OFFER_INSTALL: &str = "/install";

/// The characters that would break out of the page's own markup.
fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// A `data:` URL holding one page, percent-encoded by hand — no crate for eight lines.
fn data_url(html: String) -> String {
    let mut url = String::from("data:text/html;charset=utf-8,");
    for byte in html.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            url.push(byte as char);
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    url
}

/// An escaped `data:` page: a window that carries a sentence instead of a blank frame.
///
/// `WebviewUrl::External` accepts a `data:` URL, which is how the shell says something
/// without shipping a second HTML tree — the failure window has done it since the first
/// installable build, and an update notice is the same shape with different words.
fn text_page(heading: &str, body: &str) -> String {
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{heading}</title>\
         <body style=\"font:14px/1.6 Consolas,monospace;background:#111;color:#e8e8e8;padding:32px\">\
         <h1 style=\"font-size:15px;color:#ff7a29\">{heading}</h1>\
         <pre style=\"white-space:pre-wrap\">{}</pre></body>",
        escape_html(body),
        heading = escape_html(heading)
    );
    data_url(html)
}

/// The offer's page: both versions, one sentence, and the two buttons.
///
/// The buttons are links rather than `<button>`s because a `data:` document has no script the
/// shell registered and no IPC to call: `href` is the one thing a page with no privileges can
/// hand back, and `offer_navigation` is where it is read. Both `href`s are built from
/// `OFFER_HOST`, so the origin the page names and the origin the shell matches cannot drift.
fn offer_page(current: &str, version: &str) -> String {
    let heading = format!("Update {version} available");
    let body = format!(
        "{current} -> {version}\n\n\
         Update now downloads the installer, verifies its signature and restarts Skyhook on \
         the new version. Later leaves {current} running and sends nothing."
    );
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{heading}</title>\
         <body style=\"font:14px/1.6 Consolas,monospace;background:#111;color:#e8e8e8;padding:28px 32px\">\
         <h1 style=\"font-size:15px;color:#ff7a29\">{heading}</h1>\
         <pre style=\"white-space:pre-wrap;min-height:76px\">{body}</pre>\
         <p style=\"margin:0\">\
         <a href=\"{install}\" style=\"display:inline-block;margin-right:12px;padding:7px 18px;\
         border-radius:6px;background:#ff7a29;color:#111;font-weight:600;text-decoration:none\">\
         Update now</a>\
         <a href=\"{later}\" style=\"display:inline-block;padding:7px 18px;border-radius:6px;\
         border:1px solid #555;color:#e8e8e8;text-decoration:none\">Later</a></p></body>",
        install = format!("https://{OFFER_HOST}{OFFER_INSTALL}"),
        later = format!("https://{OFFER_HOST}/later"),
        body = escape_html(&body),
        heading = escape_html(&heading)
    );
    data_url(html)
}

/// A page that carries the reason instead of a blank window.
///
/// The usual cause is a missing `node`, and the message names the file it could
/// not start — a stack trace says less to the person in front of the screen.
fn failure_page(reason: &str) -> String {
    text_page("Skyhook could not start", reason)
}

fn open_failure(app: &AppHandle, reason: &str) -> Result<(), String> {
    let url = Url::parse(&failure_page(reason)).map_err(|err| err.to_string())?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Skyhook could not start")
        .inner_size(760.0, 420.0)
        .build()
        .map_err(|err| err.to_string())?;
    Ok(())
}

/// The links in *Help*, one line each so a moved doc or a renamed repo is one edit.
const DOCS_URL: &str = "https://github.com/seven-lynx/skyhook/blob/main/docs/README.md";
const ISSUES_URL: &str = "https://github.com/seven-lynx/skyhook/issues";
const RELEASES_URL: &str = "https://github.com/seven-lynx/skyhook/releases";

/// The window's menu bar: *File*, *View*, *Run*, *Data*, *Settings* and *Help*.
///
/// On Windows the app menu *is* the menu bar, so a flat list of every command reads as a row of
/// unrelated buttons. The items are therefore grouped by what they are for: housekeeping in
/// *File*, the renderer's sections in *View*, the batch verbs in *Run*, the pipeline's verbs in
/// *Data*, every preference in *Settings*, the links in *Help*.
///
/// *View* and *Data* deliberately own no screens and no state: *View* sets the same
/// `location.hash` the rail sets, and *Data* calls the same routes the pipeline page's cards call.
/// A second copy of either — a Rust-side section list, a Rust-side "what push does" — is how the
/// two surfaces would start disagreeing.
///
/// *Start with Windows* is a check item whose mark is read from the OS's own Run entry, so an
/// install where the entry exists shows it — nothing here remembers the answer. *Check for
/// updates automatically* is the same shape with a different source: the shell's own
/// `updates.json`, because the flag is the app's, not Windows's. Both marks are passed in rather
/// than re-read so a toggle can rebuild the menu with the value it just wrote.
///
/// *Open Settings…* sends the window to its own `#/settings` route instead of growing a second
/// settings UI here: the server, the config and that page stay the only place a setting means
/// anything. *Exit* is an ordinary item, not `PredefinedMenuItem::quit` — that one posts
/// `WM_QUIT` to the Win32 loop (muda's `run_predefined`), which the `ExitRequested` hook below
/// never sees, so the sidecar would outlive the window that owns it.
fn build_app_menu(
    app: &AppHandle,
    autostart_checked: bool,
    updates_checked: bool,
) -> tauri::Result<Menu<tauri::Wry>> {
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start with Windows",
        true,
        autostart_checked,
        None::<&str>,
    )?;
    let auto_update = CheckMenuItem::with_id(
        app,
        "auto-update",
        "Check for updates automatically",
        true,
        updates_checked,
        None::<&str>,
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "new-seeder", "New seeder…", true, Some("CmdOrCtrl+N"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-data", "Open data folder", true, None::<&str>)?,
            &MenuItem::with_id(app, "open-logs", "Open logs folder", true, None::<&str>)?,
            &MenuItem::with_id(app, "open-log", "Open latest log", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Exit", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    // The renderer's six sections, in the order its rail shows them. Each item sets the hash the
    // rail already sets — the section list is written once, in `src/gui/app.js` (`ROUTE_TITLES`).
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "go-dashboard", "Dashboard", true, Some("CmdOrCtrl+1"))?,
            &MenuItem::with_id(app, "go-seeders", "Seeders", true, Some("CmdOrCtrl+2"))?,
            &MenuItem::with_id(app, "go-pipeline", "Pipeline", true, Some("CmdOrCtrl+3"))?,
            &MenuItem::with_id(app, "go-stats", "Stats", true, Some("CmdOrCtrl+4"))?,
            &MenuItem::with_id(app, "go-curation", "Curation", true, Some("CmdOrCtrl+5"))?,
            &MenuItem::with_id(app, "go-activity", "Activity log", true, Some("CmdOrCtrl+6"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "reload-window", "Reload window", true, Some("CmdOrCtrl+R"))?,
            &MenuItem::with_id(app, "toggle-fullscreen", "Fullscreen", true, Some("F11"))?,
        ],
    )?;
    let run = Submenu::with_items(
        app,
        "Run",
        true,
        &[
            &MenuItem::with_id(app, "run-due", "Run due now", true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "run-all",
                "Run all scheduled seeders",
                true,
                Some("CmdOrCtrl+Shift+R"),
            )?,
            &MenuItem::with_id(app, "stop-all", "Stop all running jobs", true, None::<&str>)?,
        ],
    )?;
    // The pipeline page's own verbs. The two curation items are absent on purpose: pruning and
    // clearing keep their confirm in the page, and a menu cannot ask.
    let data = Submenu::with_items(
        app,
        "Data",
        true,
        &[
            &MenuItem::with_id(app, "push-staged", "Push staged to database", true, None::<&str>)?,
            &MenuItem::with_id(app, "tag-staged", "Tag staged with LLM", true, None::<&str>)?,
            &MenuItem::with_id(app, "retry-failed", "Retry failed URLs", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-staged", "Open staged folder", true, None::<&str>)?,
            &MenuItem::with_id(app, "open-trash", "Open trash folder", true, None::<&str>)?,
        ],
    )?;
    let settings = Submenu::with_items(
        app,
        "Settings",
        true,
        &[
            &autostart,
            &auto_update,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "check-updates", "Check for updates now", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-settings", "Open Settings…", true, Some("CmdOrCtrl+,"))?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "docs", "Documentation", true, None::<&str>)?,
            &MenuItem::with_id(app, "shortcuts", "Keyboard shortcuts", true, None::<&str>)?,
            &MenuItem::with_id(app, "release-notes", "Release notes", true, None::<&str>)?,
            &MenuItem::with_id(app, "report-issue", "Report an issue", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::about(
                app,
                Some("About Skyhook"),
                Some(AboutMetadata {
                    name: Some("Skyhook".to_string()),
                    version: Some(app.package_info().version.to_string()),
                    comments: Some(
                        "Self-hosted content seeder: discover, enrich, tag, and push web content \
                         to your own database."
                            .to_string(),
                    ),
                    copyright: Some("Copyright (c) 2026 seven-lynx, MIT licensed".to_string()),
                    website: Some("https://github.com/seven-lynx/skyhook".to_string()),
                    website_label: Some("GitHub".to_string()),
                    ..Default::default()
                }),
            )?,
        ],
    )?;
    Menu::with_items(app, &[&file, &view, &run, &data, &settings, &help])
}

/// The tray menu: the short list, flat.
///
/// A tray popup opens one level deep, so this is not the app menu with fewer separators — it is
/// the handful of things worth reaching with no window in front of you. *Show Skyhook* is the
/// same focus a second launch gets; *Open dashboard* and *Activity log* are the two places a
/// person comes back to, and both go through `send_to`, so an item clicked from the tray raises
/// the window it navigates. *Start with Windows* is the one preference that matters there, so the
/// update toggles stay in the window's *Settings*.
fn build_tray_menu(app: &AppHandle, autostart_checked: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start with Windows",
        true,
        autostart_checked,
        None::<&str>,
    )?;
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "show-window", "Show Skyhook", true, None::<&str>)?,
            &MenuItem::with_id(app, "go-dashboard", "Open dashboard", true, None::<&str>)?,
            &MenuItem::with_id(app, "go-activity", "Activity log", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "run-due", "Run due now", true, None::<&str>)?,
            &MenuItem::with_id(app, "stop-all", "Stop all running jobs", true, None::<&str>)?,
            &MenuItem::with_id(app, "open-log", "Open latest log", true, None::<&str>)?,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Exit", true, Some("CmdOrCtrl+Q"))?,
        ],
    )
}

/// Whether this user's launch entry exists — read from the plugin, never stored.
fn autostart_enabled(app: &AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Re-state both check marks on both menus that carry them, after a toggle.
///
/// Each item exists twice — the window's menu bar and the tray's — because each is a separate
/// menu. Both are rebuilt rather than walked: the window's check items now sit inside a
/// submenu, and `Menu::get` reads the top level only (`menu.rs:375-390`), so a walk would find
/// nothing to update and the mark would stop following its source. The tray's copy had to be
/// rebuilt anyway — `TrayIcon` in tauri 2.12 offers `set_menu` and no getter
/// (`tray/mod.rs:526`). Every mark is read from where its fact lives — *Start with Windows* from
/// the OS's Run entry, *updates* from the shell's own flag file — because a mark that disagreed
/// with its source would be the only copy of that fact anywhere.
fn sync_menu_checks(app: &AppHandle) {
    let autostart = autostart_enabled(app);
    if let Some(tray) = app.tray_by_id("skyhook") {
        match build_tray_menu(app, autostart) {
            Ok(menu) => {
                if let Err(err) = tray.set_menu(Some(menu)) {
                    eprintln!("tray menu: {err}");
                }
            }
            Err(err) => eprintln!("tray menu: {err}"),
        }
    }
    let rebuilt = build_app_menu(app, autostart, check_on_launch_enabled(app))
        .and_then(|menu| menu.set_as_app_menu());
    if let Err(err) = rebuilt {
        eprintln!("app menu: {err}");
    }
}

/// Hand a URL to the system browser — the same verb `on_navigation` gives a link out of the page.
fn open_url(app: &AppHandle, url: &str) {
    if let Err(err) = app.opener().open_url(url, None::<String>) {
        eprintln!("open {url}: {err}");
    }
}

/// Menu ids are the contract between this function and `build_app_menu` / `build_tray_menu`.
fn on_menu(app: &AppHandle, id: &str) {
    let session = app.state::<Session>();
    match id {
        // Every *Open …* item is the same verb: hand a path to the OS. The folders go through
        // `open_dir`, which makes one that has never been written — `staged` and `trash` only
        // exist once something has been staged or pruned.
        "open-data" => match session.root() {
            Some(root) => open_path(app, root, "open data folder"),
            None => eprintln!("open data folder: no session yet"),
        },
        "open-logs" => match session.root() {
            Some(root) => open_dir(app, root.join(".skyhook").join("logs"), "open logs folder"),
            None => eprintln!("open logs folder: no session yet"),
        },
        "open-log" => match session.root().and_then(|root| latest_log(&root)) {
            Some(log) => open_path(app, log, "open latest log"),
            None => eprintln!("open latest log: no log file yet"),
        },
        "open-staged" => match session.root() {
            Some(root) => open_dir(app, root.join(".skyhook").join("staged"), "open staged folder"),
            None => eprintln!("open staged folder: no session yet"),
        },
        "open-trash" => match session.root() {
            Some(root) => open_dir(app, root.join(".skyhook").join("trash"), "open trash folder"),
            None => eprintln!("open trash folder: no session yet"),
        },
        // *View*, and the tray's two navigation items: one hash on the window, which is the same
        // move the rail makes.
        "go-dashboard" => send_to(app, "#/", "open dashboard"),
        "go-seeders" => send_to(app, "#/seeders", "open seeders"),
        "go-pipeline" => send_to(app, "#/pipeline", "open pipeline"),
        "go-stats" => send_to(app, "#/stats", "open stats"),
        "go-curation" => send_to(app, "#/curation", "open curation"),
        "go-activity" => send_to(app, "#/log", "open activity log"),
        // The one route that exists for the menu: the renderer opens its own New-seeder dialog on
        // it and replaces the hash, so a reload does not reopen a dialog the user closed.
        "new-seeder" => send_to(app, "#/seeders/new", "new seeder"),
        "reload-window" => match app.get_webview_window("main") {
            Some(window) => {
                if let Err(err) = window.eval("location.reload();") {
                    eprintln!("reload window: {err}");
                }
            }
            None => eprintln!("reload window: no window yet"),
        },
        "toggle-fullscreen" => match app.get_webview_window("main") {
            Some(window) => {
                let wanted = !window.is_fullscreen().unwrap_or(false);
                if let Err(err) = window.set_fullscreen(wanted) {
                    eprintln!("fullscreen: {err}");
                }
            }
            None => eprintln!("fullscreen: no window yet"),
        },
        "run-due" => match session.base_url() {
            Some(base) => match run_due(&base, session.token().as_deref()) {
                Ok(0) => eprintln!("run due: nothing is due"),
                Ok(count) => eprintln!("run due: started {count} seeder(s)"),
                Err(err) => eprintln!("run due: {err}"),
            },
            None => eprintln!("run due: no session yet"),
        },
        // The wider run: every seeder whose cadence is `scheduled`, not only what is due now.
        "run-all" => match session.base_url() {
            Some(base) => {
                let token = session.token();
                std::thread::spawn(move || match run_all(&base, token.as_deref()) {
                    Ok(0) => eprintln!("run all: nothing is scheduled"),
                    Ok(count) => eprintln!("run all: started {count} seeder(s)"),
                    Err(err) => eprintln!("run all: {err}"),
                });
            }
            None => eprintln!("run all: no session yet"),
        },
        "stop-all" => post_in_background(app, "/api/stop", "stop all", "{}"),
        // The pipeline page's own verbs, fired exactly as its cards fire them. All three answer
        // with a job key; `/api/push` only after the staged set has been written, which is why
        // every one of them runs off the window's thread (`post_in_background`).
        "push-staged" => post_in_background(app, "/api/push", "push staged", ""),
        "tag-staged" => post_in_background(app, "/api/pipeline/tag", "tag staged", ""),
        "retry-failed" => post_in_background(app, "/api/pipeline/tag-retry-failed", "retry failed", ""),
        // The same focus a second launch gets, for a window behind another app.
        "show-window" => match app.get_webview_window("main") {
            Some(window) => {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            None => eprintln!("show window: no window yet"),
        },
        // The hash route the rail already uses, so the window lands on the page the shell
        // would otherwise have to reimplement.
        "open-settings" => send_to(app, "#/settings", "open settings"),
        "docs" => open_url(app, DOCS_URL),
        // The shortcut list has to name the page's own keys, so it lives in the renderer and
        // `applyDesktopChrome` leaves one bridge to it. Optional chaining: a page without the
        // bridge logs nothing instead of throwing on a menu click.
        "shortcuts" => match app.get_webview_window("main") {
            Some(window) => {
                if let Err(err) = window.eval("window.__skyhookShell?.shortcuts?.();") {
                    eprintln!("keyboard shortcuts: {err}");
                }
            }
            None => eprintln!("keyboard shortcuts: no window yet"),
        },
        "release-notes" => open_url(app, RELEASES_URL),
        "report-issue" => open_url(app, ISSUES_URL),
        // A per-user Run entry, written and read by the plugin: the OS keeps this
        // fact, so a reinstall or a manual edit of the registry shows through.
        "autostart" => {
            let autolaunch = app.autolaunch();
            let wanted = !autolaunch.is_enabled().unwrap_or(false);
            let result = if wanted { autolaunch.enable() } else { autolaunch.disable() };
            match result {
                Ok(()) => sync_menu_checks(app),
                // The mark is left as it was: the entry did not move, so neither does it.
                Err(err) => eprintln!("start with windows: {err}"),
            }
        }
        // The flag is the only copy of this answer: written here, read back by
        // `check_on_launch_enabled`, so the menu and the next launch cannot disagree.
        "auto-update" => {
            let wanted = !check_on_launch_enabled(app);
            match set_check_on_launch(app, wanted) {
                Ok(()) => sync_menu_checks(app),
                Err(err) => eprintln!("check for updates automatically: {err}"),
            }
        }
        // A click is consent, so this ignores the flag — it is the one way to ask from
        // an air-gapped box that had the launch check turned off. It installs nothing on its
        // own: the window it opens is the question, and *Update now* is what installs.
        "check-updates" => check_updates(app, CheckMode::Ask),
        "quit" => {
            kill_sidecar(app);
            app.exit(0);
        }
        _ => {}
    }
}

/// Kill the child explicitly, so the next launch is not refused at the lock.
///
/// `app-session.js` reclaims a lock whose pid is gone, but a child still holding
/// the port would make the next launch fail differently — so this is a kill, not
/// a hope that the process tree dies with the window.
fn kill_sidecar(app: &AppHandle) {
    let session = app.state::<Session>();
    let child = session.child.lock().ok().and_then(|mut slot| slot.take());
    if let Some(child) = child {
        if let Err(err) = child.kill() {
            eprintln!("sidecar kill: {err}");
        }
    }
}

fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = build_tray_menu(app, autostart_enabled(app))?;
    let mut tray = TrayIconBuilder::with_id("skyhook")
        .tooltip("Skyhook")
        .menu(&menu)
        // Left button raises the window, right button opens the menu — the shape a tray icon has
        // everywhere. A left click that only opened the menu made *Show Skyhook* the sole route
        // back to the window it names.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                // The same arm a second launch takes, so the two ways back cannot drift.
                on_menu(tray.app_handle(), "show-window");
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch is a focus request, not a second server: the
            // sidecar's lock would refuse it anyway (`app-session.js:55-73`).
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        // The updater is used from Rust only, so the window is granted nothing: the
        // capability allow-list in `capabilities/default.json` stays `core`, `opener`
        // and `autostart`, and `test/desktop-guard.test.mjs` keeps it that way.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Session::default())
        .setup(|app| {
            let handle = app.handle().clone();
            // Menus are built here, not by `Builder::menu`: the autostart item reads
            // the plugin's state, and plugin state exists by the time `setup` runs.
            build_app_menu(
                &handle,
                autostart_enabled(&handle),
                check_on_launch_enabled(&handle),
            )?
            .set_as_app_menu()?;
            install_tray(&handle)?;
            let token = launch_token();
            {
                let session = handle.state::<Session>();
                remember(&session.token, token.clone());
            }
            tauri::async_runtime::spawn(async move {
                match spawn_sidecar(&handle, &token).await {
                    Ok((child, info)) => {
                        eprintln!("sidecar: {} (port {})", info.base_url, info.port);
                        {
                            let session = handle.state::<Session>();
                            remember(&session.child, child);
                            remember(&session.base_url, info.base_url.clone());
                            remember(&session.root, PathBuf::from(&info.root));
                        }
                        if let Err(err) = open_dashboard(&handle, &info.base_url, &token) {
                            eprintln!("window: {err}");
                        }
                        // After the window, not before: an update download must never be
                        // the reason a launch looks slow. The flag is stored, so an
                        // air-gapped box turns this off and gets no request at all. The
                        // flag is also the consent here, which is why this mode installs.
                        if check_on_launch_enabled(&handle) {
                            check_updates(&handle, CheckMode::Launch);
                        }
                    }
                    Err(err) => {
                        eprintln!("sidecar: {err}");
                        if let Err(open_err) = open_failure(&handle, &err) {
                            eprintln!("window: {open_err}");
                        }
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Skyhook shell")
        .run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. }) {
                kill_sidecar(app);
            }
        });
}




