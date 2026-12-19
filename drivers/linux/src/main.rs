use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DRIVER_VERSION: &str = "0.8.2";

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
static EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

extern "C" fn handle_sigusr1(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

extern "C" fn handle_exit_signal(_sig: libc::c_int) {
    EXIT_REQUESTED.store(true, Ordering::SeqCst);
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);

        let mut sa_usr1: libc::sigaction = std::mem::zeroed();
        sa_usr1.sa_sigaction = handle_sigusr1 as *const () as libc::sighandler_t;
        libc::sigemptyset(&mut sa_usr1.sa_mask);
        sa_usr1.sa_flags = 0;
        libc::sigaction(libc::SIGUSR1, &sa_usr1, std::ptr::null_mut());

        let mut sa_exit: libc::sigaction = std::mem::zeroed();
        sa_exit.sa_sigaction = handle_exit_signal as *const () as libc::sighandler_t;
        libc::sigemptyset(&mut sa_exit.sa_mask);
        sa_exit.sa_flags = 0;
        libc::sigaction(libc::SIGTERM, &sa_exit, std::ptr::null_mut());
        libc::sigaction(libc::SIGINT, &sa_exit, std::ptr::null_mut());
    }
}

fn ensure_private_dir(dir: &Path) {
    let _ = fs::create_dir_all(dir);
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
}

fn get_run_dir() -> PathBuf {
    if let Ok(custom) = env::var("ANTIGRAVITY_HANDS_RUN_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".gemini")
                .join("antigravity-hands")
                .join("run");
        }
    }
    if let Ok(xdg) = env::var("XDG_RUNTIME_DIR") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("antigravity-hands-run");
        }
    }
    env::temp_dir().join("antigravity-hands-run")
}

fn sweep_stale_pid_files(run_dir: &Path) {
    let entries = match fs::read_dir(run_dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let own_pid = std::process::id();
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n,
            None => continue,
        };
        let pid_str = match name
            .strip_prefix("antigravity-hands-driver-")
            .and_then(|s| s.strip_suffix(".pid"))
        {
            Some(s) => s,
            None => continue,
        };
        let pid: u32 = match pid_str.parse() {
            Ok(p) if p > 0 && p != own_pid => p,
            _ => continue,
        };
        let is_dead = unsafe { libc::kill(pid as libc::pid_t, 0) != 0 }
            && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if is_dead {
            let _ = fs::remove_file(&path);
        }
    }
}

fn register_pid_file() -> PathBuf {
    let run_dir = get_run_dir();
    ensure_private_dir(&run_dir);
    sweep_stale_pid_files(&run_dir);
    let pid = std::process::id();
    let pid_file = run_dir.join(format!("antigravity-hands-driver-{}.pid", pid));
    if let Ok(mut f) = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&pid_file)
    {
        let _ = writeln!(f, "{}", pid);
    }
    pid_file
}

fn read_rss_mb() -> Option<f64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb: f64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some((kb / 1024.0 * 10.0).round() / 10.0);
        }
    }
    None
}

#[derive(Deserialize)]
struct DriverRequest {
    id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct ErrorPayload {
    code: String,
    message: String,
    retryable: bool,
}

fn send_ok(stdout: &mut impl Write, id: &str, result: Value) {
    let line = json!({ "id": id, "ok": true, "result": result });
    let _ = writeln!(stdout, "{}", line);
    let _ = stdout.flush();
}

fn send_err(stdout: &mut impl Write, id: &str, code: &str, message: &str, retryable: bool) {
    let line = json!({
        "id": id,
        "ok": false,
        "error": ErrorPayload {
            code: code.to_string(),
            message: message.to_string(),
            retryable,
        }
    });
    let _ = writeln!(stdout, "{}", line);
    let _ = stdout.flush();
}

fn is_wayland() -> bool {
    env::var("WAYLAND_DISPLAY").map(|v| !v.trim().is_empty()).unwrap_or(false)
}

fn has_x11() -> bool {
    env::var("DISPLAY").map(|v| !v.trim().is_empty()).unwrap_or(false)
}

fn has_tool(name: &str) -> bool {
    static CACHE: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(&found) = map.get(name) {
            return found;
        }
    }
    let found = env::var_os("PATH")
        .map(|paths| {
            env::split_paths(&paths).any(|dir| {
                let full = dir.join(name);
                fs::metadata(&full)
                    .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);
    if let Ok(mut map) = cache.lock() {
        map.insert(name.to_string(), found);
    }
    found
}

fn is_hyprland() -> bool {
    is_wayland()
        && env::var("HYPRLAND_INSTANCE_SIGNATURE")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
        && has_tool("hyprctl")
}

fn is_sway() -> bool {
    is_wayland()
        && env::var("SWAYSOCK").map(|v| !v.trim().is_empty()).unwrap_or(false)
        && has_tool("swaymsg")
}

fn has_atspi() -> bool {
    static PROBED: OnceLock<bool> = OnceLock::new();
    *PROBED.get_or_init(|| {
        if !has_tool("python3") {
            return false;
        }
        Command::new("python3")
            .args(["-c", "import gi; gi.require_version('Atspi','2.0')"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    })
}

fn run_cmd(program: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Failed to invoke {}: {}", program, e))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn pipe_to_cmd(program: &str, args: &[&str], input: &str) -> Result<(), String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        // Do not pipe stderr: xclip/wl-copy fork a daemon child that keeps stderr open
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {}", program, e))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.as_bytes());
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{} exited with status {}", program, status))
    }
}

fn list_windows_hyprland(app_filter: Option<&str>) -> Result<Value, String> {
    let out = run_cmd("hyprctl", &["clients", "-j"])?;
    let clients: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    let active_addr = run_cmd("hyprctl", &["activewindow", "-j"])
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["address"].as_str().map(|s| s.to_string()));
    let needle = app_filter.map(|s| s.to_lowercase());
    let mut windows = Vec::new();

    for c in clients {
        let addr = c["address"].as_str().unwrap_or("0x0");
        let wid = u64::from_str_radix(addr.trim_start_matches("0x"), 16).unwrap_or(0);
        let pid = c["pid"].as_i64().unwrap_or(0);
        let app = c["class"].as_str().unwrap_or("unknown").to_string();
        let title = c["title"].as_str().unwrap_or("").to_string();
        let x = c["at"][0].as_f64().unwrap_or(0.0);
        let y = c["at"][1].as_f64().unwrap_or(0.0);
        let w = c["size"][0].as_f64().unwrap_or(0.0);
        let h = c["size"][1].as_f64().unwrap_or(0.0);
        let hidden = c["hidden"].as_bool().unwrap_or(false);

        if let Some(ref n) = needle {
            if !app.to_lowercase().contains(n) && !title.to_lowercase().contains(n) {
                continue;
            }
        }
        windows.push(json!({
            "window_id": wid,
            "pid": pid,
            "app": app,
            "title": title,
            "bounds": { "x": x, "y": y, "width": w, "height": h },
            "is_frontmost": active_addr.as_deref() == Some(addr),
            "is_minimized": hidden
        }));
    }
    Ok(json!({ "windows": windows }))
}

fn collect_sway_nodes(node: &Value, needle: &Option<String>, out: &mut Vec<Value>) {
    let is_window = node["type"].as_str() == Some("con") || node["type"].as_str() == Some("floating_con");
    if is_window && node["pid"].as_i64().is_some() {
        let wid = node["id"].as_u64().unwrap_or(0);
        let pid = node["pid"].as_i64().unwrap_or(0);
        let app = node["app_id"]
            .as_str()
            .or_else(|| node["window_properties"]["class"].as_str())
            .unwrap_or("unknown")
            .to_string();
        let title = node["name"].as_str().unwrap_or("").to_string();
        let rect = &node["rect"];
        let focused = node["focused"].as_bool().unwrap_or(false);
        let visible = node["visible"].as_bool().unwrap_or(true);
        let matches = match needle {
            Some(n) => app.to_lowercase().contains(n) || title.to_lowercase().contains(n),
            None => true,
        };
        if matches {
            out.push(json!({
                "window_id": wid,
                "pid": pid,
                "app": app,
                "title": title,
                "bounds": {
                    "x": rect["x"].as_f64().unwrap_or(0.0),
                    "y": rect["y"].as_f64().unwrap_or(0.0),
                    "width": rect["width"].as_f64().unwrap_or(0.0),
                    "height": rect["height"].as_f64().unwrap_or(0.0)
                },
                "is_frontmost": focused,
                "is_minimized": !visible
            }));
        }
    }
    if let Some(arr) = node["nodes"].as_array() {
        for child in arr {
            collect_sway_nodes(child, needle, out);
        }
    }
    if let Some(arr) = node["floating_nodes"].as_array() {
        for child in arr {
            collect_sway_nodes(child, needle, out);
        }
    }
}

fn list_windows_sway(app_filter: Option<&str>) -> Result<Value, String> {
    let out = run_cmd("swaymsg", &["-t", "get_tree"])?;
    let tree: Value = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    let needle = app_filter.map(|s| s.to_lowercase());
    let mut windows = Vec::new();
    collect_sway_nodes(&tree, &needle, &mut windows);
    Ok(json!({ "windows": windows }))
}

fn list_windows(app_filter: Option<&str>) -> Result<Value, String> {
    if is_hyprland() {
        if let Ok(res) = list_windows_hyprland(app_filter) {
            return Ok(res);
        }
    }
    if is_sway() {
        if let Ok(res) = list_windows_sway(app_filter) {
            return Ok(res);
        }
    }

    let out = run_cmd("wmctrl", &["-lGp"])?;
    let active_wid = run_cmd("xdotool", &["getactivewindow"])
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let needle = app_filter.map(|s| s.to_lowercase());
    let mut windows = Vec::new();

    for line in out.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }
        let wid = u64::from_str_radix(parts[0].trim_start_matches("0x"), 16).unwrap_or(0);
        let pid = parts[2].parse::<i64>().unwrap_or(0);
        let x = parts[3].parse::<f64>().unwrap_or(0.0);
        let y = parts[4].parse::<f64>().unwrap_or(0.0);
        let w = parts[5].parse::<f64>().unwrap_or(0.0);
        let h = parts[6].parse::<f64>().unwrap_or(0.0);
        let title = parts[8..].join(" ");
        let app = fs::read_to_string(format!("/proc/{}/comm", pid))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| format!("pid:{}", pid));

        if let Some(ref n) = needle {
            if !app.to_lowercase().contains(n) && !title.to_lowercase().contains(n) {
                continue;
            }
        }

        windows.push(json!({
            "window_id": wid,
            "pid": pid,
            "app": app,
            "title": title,
            "bounds": { "x": x, "y": y, "width": w, "height": h },
            "is_frontmost": wid == active_wid,
            "is_minimized": false
        }));
    }

    Ok(json!({ "windows": windows }))
}

fn resolve_window(app: Option<&str>, pid: Option<i64>, window_id: Option<u64>) -> Result<Value, String> {
    let list_val = list_windows(None)?;
    let wins = list_val["windows"].as_array().cloned().unwrap_or_default();
    let found = if let Some(wid) = window_id {
        wins.into_iter().find(|w| w["window_id"].as_u64() == Some(wid))
    } else if let Some(p) = pid {
        wins.into_iter().find(|w| w["pid"].as_i64() == Some(p))
    } else if let Some(a) = app.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let low = a.to_lowercase();
        wins.iter()
            .find(|w| w["app"].as_str().map(|s| s.to_lowercase() == low).unwrap_or(false))
            .cloned()
            .or_else(|| {
                wins.into_iter().find(|w| {
                    w["app"].as_str().map(|s| s.to_lowercase().contains(&low)).unwrap_or(false)
                        || w["title"].as_str().map(|s| s.to_lowercase().contains(&low)).unwrap_or(false)
                })
            })
    } else {
        None
    };
    found.ok_or_else(|| "Requested Linux target window not found.".to_string())
}

fn capture_focus_state() -> Value {
    if is_hyprland() {
        if let Ok(raw) = run_cmd("hyprctl", &["activewindow", "-j"]) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                let wid = v["address"]
                    .as_str()
                    .and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok());
                let pid = v["pid"].as_i64().filter(|&p| p > 0);
                let app = v["class"].as_str().map(|s| s.to_string()).filter(|s| !s.is_empty());
                return json!({ "pid": pid, "app": app, "window_id": wid });
            }
        }
    }
    if is_sway() {
        if let Ok(v) = list_windows_sway(None) {
            if let Some(win) = v["windows"]
                .as_array()
                .and_then(|arr| arr.iter().find(|w| w["is_frontmost"].as_bool() == Some(true)))
            {
                return json!({
                    "pid": win["pid"].as_i64(),
                    "app": win["app"].as_str(),
                    "window_id": win["window_id"].as_u64()
                });
            }
        }
    }
    let mut wid: Option<u64> = None;
    let mut pid: Option<i64> = None;
    let mut app: Option<String> = None;
    let mut cursor: Value = Value::Null;
    if has_x11() && has_tool("xdotool") {
        wid = run_cmd("xdotool", &["getactivewindow"])
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok());
        if let Some(w) = wid {
            pid = run_cmd("xdotool", &["getwindowpid", &w.to_string()])
                .ok()
                .and_then(|s| s.trim().parse::<i64>().ok());
            if let Some(p) = pid {
                app = fs::read_to_string(format!("/proc/{}/comm", p))
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
        }
        if let Ok(loc) = run_cmd("xdotool", &["getmouselocation", "--shell"]) {
            let mut cx: Option<f64> = None;
            let mut cy: Option<f64> = None;
            for line in loc.lines() {
                if let Some(rest) = line.strip_prefix("X=") {
                    cx = rest.trim().parse::<f64>().ok();
                } else if let Some(rest) = line.strip_prefix("Y=") {
                    cy = rest.trim().parse::<f64>().ok();
                }
            }
            if let (Some(x), Some(y)) = (cx, cy) {
                cursor = json!({ "x": x, "y": y });
            }
        }
    }
    let mut obj = json!({ "pid": pid, "app": app, "window_id": wid });
    if !cursor.is_null() {
        obj["cursor"] = cursor;
    }
    obj
}

fn focus_window_by_id(wid: u64) -> Result<(), String> {
    if is_hyprland() {
        run_cmd("hyprctl", &["dispatch", "focuswindow", &format!("address:0x{:x}", wid)]).map(|_| ())
    } else if is_sway() {
        run_cmd("swaymsg", &[&format!("[con_id={}] focus", wid)]).map(|_| ())
    } else if has_tool("xdotool") {
        run_cmd("xdotool", &["windowactivate", &wid.to_string()]).map(|_| ())
    } else if has_tool("wmctrl") {
        run_cmd("wmctrl", &["-ia", &format!("0x{:x}", wid)]).map(|_| ())
    } else {
        Err("No window focus tool found (install xdotool/wmctrl on X11, or run on Hyprland/Sway).".to_string())
    }
}

fn release_all_keys() {
    if has_x11() && has_tool("xdotool") {
        let _ = run_cmd(
            "xdotool",
            &["keyup", "Shift_L", "Shift_R", "Control_L", "Control_R", "Alt_L", "Alt_R", "Super_L", "Super_R"],
        );
    }
    if is_wayland() && has_tool("ydotool") {
        let _ = run_cmd("ydotool", &["key", "42:0", "54:0", "29:0", "97:0", "56:0", "100:0", "125:0", "126:0"]);
    }
}

fn req_coord(params: &Value, key: &str) -> Result<i64, String> {
    match params[key].as_f64() {
        Some(v) if v.is_finite() => Ok(v.round() as i64),
        _ => Err(format!("Missing or non-finite coordinate \"{}\"", key)),
    }
}

fn send_paste_shortcut() -> Result<(), String> {
    if is_wayland() {
        if has_tool("wtype") {
            return run_cmd("wtype", &["-M", "ctrl", "v", "-m", "ctrl"]).map(|_| ());
        }
        if has_tool("ydotool") {
            // Linux keycodes: KEY_LEFTCTRL=29, KEY_V=47
            return run_cmd("ydotool", &["key", "29:1", "47:1", "47:0", "29:0"]).map(|_| ());
        }
    }
    run_cmd("xdotool", &["key", "--clearmodifiers", "ctrl+v"]).map(|_| ())
}

fn type_text_lossless(text: &str, clear_first: bool) -> Result<(), String> {
    if clear_first {
        if is_wayland() && has_tool("wtype") {
            let _ = run_cmd("wtype", &["-M", "ctrl", "a", "-m", "ctrl", "-k", "BackSpace"]);
        } else if is_wayland() && has_tool("ydotool") {
            // KEY_LEFTCTRL=29, KEY_A=30, KEY_BACKSPACE=14
            let _ = run_cmd("ydotool", &["key", "29:1", "30:1", "30:0", "29:0", "14:1", "14:0"]);
        } else {
            let _ = run_cmd("xdotool", &["key", "--clearmodifiers", "ctrl+a", "BackSpace"]);
        }
        thread::sleep(Duration::from_millis(40));
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            return Err("Automation halted by emergency stop signal.".to_string());
        }
    }

    if text.is_empty() {
        return Ok(());
    }

    if is_wayland() && has_tool("wl-copy") && has_tool("wl-paste") {
        let backup = run_cmd("wl-paste", &["-n"]).ok();
        pipe_to_cmd("wl-copy", &[], text)?;
        thread::sleep(Duration::from_millis(30));
        let paste_res = if STOP_REQUESTED.load(Ordering::SeqCst) {
            Err("Automation halted by emergency stop signal.".to_string())
        } else {
            send_paste_shortcut()
        };
        if paste_res.is_ok() {
            thread::sleep(Duration::from_millis(80));
        }
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("wl-copy", &[], &prev);
        } else {
            let _ = run_cmd("wl-copy", &["--clear"]);
        }
        return paste_res;
    }

    if has_x11() && has_tool("xclip") {
        let backup = run_cmd("xclip", &["-selection", "clipboard", "-o"]).ok();
        pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], text)?;
        thread::sleep(Duration::from_millis(30));
        let paste_res = if STOP_REQUESTED.load(Ordering::SeqCst) {
            Err("Automation halted by emergency stop signal.".to_string())
        } else {
            send_paste_shortcut()
        };
        if paste_res.is_ok() {
            thread::sleep(Duration::from_millis(80));
        }
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], &prev);
        } else {
            let _ = pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], "");
        }
        return paste_res;
    }

    if is_wayland() && has_tool("wtype") {
        return run_cmd("wtype", &["--", text]).map(|_| ());
    }

    run_cmd("xdotool", &["type", "--clearmodifiers", "--", text]).map(|_| ())
}

fn map_x11_key(key: &str) -> String {
    match key.to_lowercase().as_str() {
        "enter" | "return" => "Return".to_string(),
        "esc" | "escape" => "Escape".to_string(),
        "tab" => "Tab".to_string(),
        "space" => "space".to_string(),
        "backspace" => "BackSpace".to_string(),
        "delete" | "forwarddelete" => "Delete".to_string(),
        "up" => "Up".to_string(),
        "down" => "Down".to_string(),
        "left" => "Left".to_string(),
        "right" => "Right".to_string(),
        "pageup" => "Page_Up".to_string(),
        "pagedown" => "Page_Down".to_string(),
        "home" => "Home".to_string(),
        "end" => "End".to_string(),
        "f1" => "F1".to_string(),
        "f2" => "F2".to_string(),
        "f3" => "F3".to_string(),
        "f4" => "F4".to_string(),
        "f5" => "F5".to_string(),
        "f6" => "F6".to_string(),
        "f7" => "F7".to_string(),
        "f8" => "F8".to_string(),
        "f9" => "F9".to_string(),
        "f10" => "F10".to_string(),
        "f11" => "F11".to_string(),
        "f12" => "F12".to_string(),
        "-" | "minus" => "minus".to_string(),
        "=" | "equal" | "equals" => "equal".to_string(),
        "[" | "bracketleft" => "bracketleft".to_string(),
        "]" | "bracketright" => "bracketright".to_string(),
        "\\" | "backslash" => "backslash".to_string(),
        ";" | "semicolon" => "semicolon".to_string(),
        "'" | "quote" | "apostrophe" => "apostrophe".to_string(),
        "," | "comma" => "comma".to_string(),
        "." | "period" => "period".to_string(),
        "/" | "slash" => "slash".to_string(),
        "`" | "grave" | "backquote" => "grave".to_string(),
        "cmd" | "command" | "meta" | "super" | "win" => "Super_L".to_string(),
        "ctrl" | "control" => "ctrl".to_string(),
        "alt" | "option" => "alt".to_string(),
        "shift" => "shift".to_string(),
        other => other.to_string(),
    }
}

fn is_modifier_name(key: &str) -> bool {
    matches!(
        key.to_lowercase().as_str(),
        "ctrl" | "control" | "alt" | "option" | "shift" | "cmd" | "command" | "meta" | "super" | "win"
    )
}

fn press_key_once(key: &str, modifiers: &[String]) -> Result<(), String> {
    if is_wayland() && has_tool("wtype") {
        let mut args: Vec<String> = Vec::new();
        for m in modifiers {
            let wm = match m.to_lowercase().as_str() {
                "ctrl" | "control" => "ctrl",
                "alt" | "option" => "alt",
                "shift" => "shift",
                "cmd" | "command" | "meta" | "super" | "win" => "logo",
                _ => continue,
            };
            args.push("-M".to_string());
            args.push(wm.to_string());
        }
        let mapped = map_x11_key(key);
        if mapped.chars().count() == 1 && !mapped.starts_with('-') {
            args.push(mapped);
        } else {
            args.push("-k".to_string());
            args.push(mapped);
        }
        for m in modifiers.iter().rev() {
            let wm = match m.to_lowercase().as_str() {
                "ctrl" | "control" => "ctrl",
                "alt" | "option" => "alt",
                "shift" => "shift",
                "cmd" | "command" | "meta" | "super" | "win" => "logo",
                _ => continue,
            };
            args.push("-m".to_string());
            args.push(wm.to_string());
        }
        let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        return run_cmd("wtype", &refs).map(|_| ());
    }

    let mut combo: Vec<String> = modifiers.iter().map(|m| map_x11_key(m)).collect();
    combo.push(map_x11_key(key));
    let joined = combo.join("+");
    run_cmd("xdotool", &["key", "--clearmodifiers", "--", &joined]).map(|_| ())
}

fn read_png_dimensions(bytes: &[u8]) -> (u32, u32) {
    // Standard PNG IHDR width (bytes 16..20) & height (bytes 20..24) big-endian
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (w, h);
    }
    (0, 0)
}

struct CaptureOutcome {
    path: PathBuf,
    origin_x: f64,
    origin_y: f64,
    app: Option<String>,
    window_id: Option<u64>,
}

fn capture_png(target: Option<&Value>) -> Result<CaptureOutcome, String> {
    let tmp_dir = get_run_dir().join("tmp");
    ensure_private_dir(&tmp_dir);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = tmp_dir.join(format!("agy-hands-linux-{}-{}-{}.png", std::process::id(), ts, seq));
    let p_str = path.to_string_lossy().to_string();

    let window_id = target.and_then(|t| t["window_id"].as_u64());
    let app = target.and_then(|t| t["app"].as_str().map(|s| s.to_string()));
    let bounds = target.and_then(|t| {
        let b = &t["bounds"];
        let x = b["x"].as_f64()?;
        let y = b["y"].as_f64()?;
        let w = b["width"].as_f64()?;
        let h = b["height"].as_f64()?;
        if w >= 1.0 && h >= 1.0 {
            Some((x, y, w, h))
        } else {
            None
        }
    });

    if is_wayland() && has_tool("grim") {
        if let Some((x, y, w, h)) = bounds {
            let geom = format!("{},{} {}x{}", x.round() as i64, y.round() as i64, w.round() as u64, h.round() as u64);
            run_cmd("grim", &["-g", &geom, &p_str])?;
            return Ok(CaptureOutcome { path, origin_x: x, origin_y: y, app, window_id });
        }
        run_cmd("grim", &[&p_str])?;
        return Ok(CaptureOutcome { path, origin_x: 0.0, origin_y: 0.0, app, window_id });
    }
    if has_x11() && has_tool("import") {
        let wid_str = window_id
            .map(|w| format!("0x{:x}", w))
            .unwrap_or_else(|| "root".to_string());
        run_cmd("import", &["-window", &wid_str, &p_str])?;
        let (ox, oy) = bounds.map(|(x, y, _, _)| (x, y)).unwrap_or((0.0, 0.0));
        return Ok(CaptureOutcome { path, origin_x: ox, origin_y: oy, app, window_id });
    }
    if has_x11() && has_tool("scrot") {
        if let Some((x, y, w, h)) = bounds {
            let area = format!("{},{},{},{}", x.round() as i64, y.round() as i64, w.round() as u64, h.round() as u64);
            if run_cmd("scrot", &["-a", &area, &p_str]).is_ok() {
                return Ok(CaptureOutcome { path, origin_x: x, origin_y: y, app, window_id });
            }
        }
        run_cmd("scrot", &[&p_str])?;
        return Ok(CaptureOutcome { path, origin_x: 0.0, origin_y: 0.0, app: None, window_id: None });
    }
    Err("No screenshot tool found (install `grim` on Wayland, or imagemagick `import` / `scrot` on X11).".to_string())
}

fn run_tesseract_ocr(png_path: &Path, origin_x: f64, origin_y: f64) -> Result<Vec<Value>, String> {
    if !has_tool("tesseract") {
        return Err("tesseract is not installed (install tesseract-ocr and tesseract-ocr-chi-sim).".to_string());
    }
    let p_str = png_path.to_string_lossy().to_string();
    let tsv = run_cmd("tesseract", &[&p_str, "stdout", "-l", "chi_sim+eng", "tsv"])
        .or_else(|_| run_cmd("tesseract", &[&p_str, "stdout", "tsv"]))?;

    let mut lines = Vec::new();
    for (idx, row) in tsv.lines().enumerate() {
        if idx == 0 {
            continue;
        }
        let cols: Vec<&str> = row.split('\t').collect();
        if cols.len() < 12 || cols[0] != "5" {
            continue;
        }
        let text = cols[11].trim();
        if text.is_empty() {
            continue;
        }
        let x: f64 = cols[6].parse().unwrap_or(0.0) + origin_x;
        let y: f64 = cols[7].parse().unwrap_or(0.0) + origin_y;
        let w: f64 = cols[8].parse().unwrap_or(0.0);
        let h: f64 = cols[9].parse().unwrap_or(0.0);
        let conf: f64 = cols[10].parse::<f64>().unwrap_or(90.0) / 100.0;
        lines.push(json!({
            "text": text,
            "confidence": conf.clamp(0.0, 1.0),
            "bounds": { "x": x, "y": y, "width": w, "height": h },
            "center": { "x": (x + w / 2.0).round(), "y": (y + h / 2.0).round() }
        }));
    }
    Ok(lines)
}

/// Optional Linux AT-SPI2 accessibility bridge via python3 + gi.repository.Atspi (no build-time C link deps).
fn run_atspi_snapshot(app_filter: Option<&str>, max_depth: usize, max_nodes: usize) -> Result<Value, String> {
    if !has_tool("python3") {
        return Err("python3 not installed for Linux AT-SPI2 bridge".to_string());
    }
    let py_script = r#"
import json, sys
try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except Exception as e:
    print(json.dumps({"error": f"AT-SPI2 unavailable: {e}"}))
    sys.exit(2)

needle = (sys.argv[1] or "").strip().lower()
max_depth = int(sys.argv[2])
max_nodes = int(sys.argv[3])
desktop = Atspi.get_desktop(0)
target_app = None
for i in range(desktop.get_child_count()):
    app = desktop.get_child_at_index(i)
    if not app:
        continue
    name = (app.get_name() or "").strip()
    if not needle or needle in name.lower():
        if app.get_child_count() > 0:
            target_app = app
            break

if not target_app:
    print(json.dumps({"error": f"No AT-SPI2 application matched '{needle}'"}))
    sys.exit(3)

nodes = []
truncated = False
visited = 0
max_visited = 10000
interactive = {"push button","toggle button","text","entry","password text","check box","radio button","menu item","link","page tab","combo box","slider","table cell","list item"}

def walk(obj, depth, path):
    global truncated, visited
    visited += 1
    if len(nodes) >= max_nodes or visited > max_visited:
        truncated = True
        return
    if depth > max_depth or not obj:
        return
    try:
        role = obj.get_role_name() or "unknown"
        name = (obj.get_name() or "").strip()
        is_secure = (role == "password text")
        comp = obj.get_component_iface()
        ext = comp.get_extents(Atspi.CoordType.SCREEN) if comp else None
        has_geo = bool(ext and ext.width > 1 and ext.height > 1)
        actions = []
        act = obj.get_action_iface()
        if act:
            for k in range(act.get_n_actions()):
                an = act.get_action_name(k)
                if an:
                    actions.append(an)
        val = None
        if not is_secure:
            ti = obj.get_text_iface()
            if ti:
                cc = ti.get_character_count()
                if cc > 0:
                    val = ti.get_text(0, min(cc, 200))
        if has_geo and (role in interactive or actions or (role in ("label","heading","static") and (name or val))):
            nodes.append({
                "ref": f"@e{len(nodes)+1}",
                "role": role,
                "label": (name or (val or ""))[:160],
                "value": None if is_secure else (val[:240] if val else None),
                "enabled": True,
                "focused": False,
                "is_secure": is_secure,
                "bounds": {"x": ext.x, "y": ext.y, "width": ext.width, "height": ext.height},
                # Linux driver does not implement ax_action yet; leave actions empty so callers click coordinates
                "actions": [],
                "path": path
            })
        cnt = obj.get_child_count()
        for idx in range(cnt):
            if len(nodes) >= max_nodes:
                truncated = True
                break
            walk(obj.get_child_at_index(idx), depth + 1, path + [idx])
    except Exception:
        pass

win = target_app.get_child_at_index(0)
walk(win, 0, [])
print(json.dumps({
    "app": target_app.get_name() or "LinuxApp",
    "pid": target_app.get_process_id(),
    "window_title": (win.get_name() or "") if win else "",
    "nodes": nodes,
    "truncated": truncated
}))
"#;
    let md = max_depth.to_string();
    let mn = max_nodes.to_string();
    let out = Command::new("python3")
        .args(["-c", py_script, app_filter.unwrap_or(""), &md, &mn])
        .output()
        .map_err(|e| format!("Failed to invoke AT-SPI2 bridge: {}", e))?;
    let stdout_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        serde_json::from_str::<Value>(&stdout_str).map_err(|e| e.to_string())
    } else {
        Err(if stdout_str.is_empty() {
            String::from_utf8_lossy(&out.stderr).trim().to_string()
        } else {
            stdout_str
        })
    }
}

fn main() {
    // Install signal handlers BEFORE registering PID file so SIGUSR1/SIGTERM are never missed
    install_signal_handlers();
    let pid_file = register_pid_file();

    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut stdout = io::stdout();
    let mut emergency_stopped = false;
    let mut line = String::new();

    loop {
        if EXIT_REQUESTED.load(Ordering::SeqCst) {
            break;
        }
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                if STOP_REQUESTED.load(Ordering::SeqCst) {
                    emergency_stopped = true;
                    release_all_keys();
                }
                if EXIT_REQUESTED.load(Ordering::SeqCst) {
                    break;
                }
                continue;
            }
            Err(_) => break,
        }

        if STOP_REQUESTED.load(Ordering::SeqCst) {
            emergency_stopped = true;
        }

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: DriverRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(_) => {
                eprintln!("[antigravity-hands-linux] Invalid JSON request");
                continue;
            }
        };

        let is_mutating = matches!(
            req.method.as_str(),
            "click" | "move_mouse" | "drag" | "scroll" | "type_text" | "press_key" | "hotkey"
        );
        if is_mutating && emergency_stopped {
            send_err(&mut stdout, &req.id, "emergency_stop", "Automation halted by emergency stop signal.", false);
            continue;
        }

        match req.method.as_str() {
            "health" => {
                let display = if is_wayland() {
                    "wayland"
                } else if has_x11() {
                    "x11"
                } else {
                    "headless"
                };
                let mut caps = vec!["ndjson_v1", "native_repeat", "sigusr1_stop"];
                if has_x11() && has_tool("xdotool") { caps.push("x11_input"); }
                if is_wayland() && (has_tool("wtype") || has_tool("ydotool")) { caps.push("wayland_input"); }
                if (has_x11() && has_tool("wmctrl")) || is_hyprland() || is_sway() { caps.push("window_list"); }
                if (has_x11() && has_tool("xclip")) || (is_wayland() && has_tool("wl-copy")) { caps.push("lossless_clipboard"); }
                if (has_x11() && (has_tool("import") || has_tool("scrot"))) || (is_wayland() && has_tool("grim")) { caps.push("window_screenshot"); }
                if has_tool("tesseract") { caps.push("tesseract_ocr"); }
                if has_atspi() { caps.push("atspi2_bridge"); }

                send_ok(&mut stdout, &req.id, json!({
                    "driver": "linux-rust",
                    "version": DRIVER_VERSION,
                    "os": "linux",
                    "arch": env::consts::ARCH,
                    "os_version": display,
                    "permissions": {
                        "accessibility": display != "headless",
                        "screen_recording": display != "headless"
                    },
                    "capabilities": caps,
                    "emergency_stopped": emergency_stopped,
                    "rss_mb": read_rss_mb()
                }));
            }
            "reset_stop" => {
                STOP_REQUESTED.store(false, Ordering::SeqCst);
                emergency_stopped = false;
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "list_windows" => {
                match list_windows(req.params["app"].as_str()) {
                    Ok(mut res) => {
                        let fg = capture_focus_state();
                        res["frontmost_app"] = fg["app"].clone();
                        send_ok(&mut stdout, &req.id, res);
                    }
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "focus_app" => {
                let app = req.params["app"].as_str();
                let pid = req.params["pid"].as_i64();
                let wid = req.params["window_id"].as_u64();
                if app.is_none() && pid.is_none() && wid.is_none() {
                    send_err(&mut stdout, &req.id, "window_not_found", "focus_app requires app, pid, or window_id", false);
                    continue;
                }
                match resolve_window(app, pid, wid) {
                    Ok(target) => {
                        let target_wid = match target["window_id"].as_u64() {
                            Some(w) => w,
                            None => {
                                send_err(&mut stdout, &req.id, "window_not_found", "Matched window has no window_id", true);
                                continue;
                            }
                        };
                        match focus_window_by_id(target_wid) {
                            Ok(()) => {
                                let after = capture_focus_state();
                                let is_frontmost = after["window_id"].as_u64() == Some(target_wid);
                                send_ok(&mut stdout, &req.id, json!({
                                    "ok": true,
                                    "app": target["app"],
                                    "pid": target["pid"],
                                    "window_id": target_wid,
                                    "title": target["title"],
                                    "bounds": target["bounds"],
                                    "is_frontmost": is_frontmost
                                }));
                            }
                            Err(e) => send_err(&mut stdout, &req.id, "window_not_found", &e, true),
                        }
                    }
                    Err(e) => send_err(&mut stdout, &req.id, "window_not_found", &e, true),
                }
            }
            "capture_focus_state" => {
                send_ok(&mut stdout, &req.id, capture_focus_state());
            }
            "restore_focus_state" => {
                let wid = req.params["window_id"].as_u64();
                let pid = req.params["pid"].as_i64();
                let app = req.params["app"].as_str();
                if let Some(w) = wid {
                    let _ = focus_window_by_id(w);
                } else if pid.is_some() || app.is_some() {
                    if let Ok(target) = resolve_window(app, pid, None) {
                        if let Some(w) = target["window_id"].as_u64() {
                            let _ = focus_window_by_id(w);
                        }
                    }
                }
                if let Some(cur) = req.params["cursor"].as_object() {
                    if let (Some(cx), Some(cy)) = (cur.get("x").and_then(|v| v.as_f64()), cur.get("y").and_then(|v| v.as_f64())) {
                        if cx.is_finite() && cy.is_finite() {
                            let xs = (cx.round() as i64).to_string();
                            let ys = (cy.round() as i64).to_string();
                            if is_wayland() && has_tool("ydotool") {
                                let _ = run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys]);
                            } else if has_x11() && has_tool("xdotool") {
                                let _ = run_cmd("xdotool", &["mousemove", "--", &xs, &ys]);
                            }
                        }
                    }
                }
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "click" => {
                let (x, y) = match (req_coord(&req.params, "x"), req_coord(&req.params, "y")) {
                    (Ok(x), Ok(y)) => (x, y),
                    (Err(e), _) | (_, Err(e)) => {
                        send_err(&mut stdout, &req.id, "internal_error", &e, false);
                        continue;
                    }
                };
                let is_right = req.params["button"].as_str() == Some("right");
                let count = req.params["click_count"].as_u64().unwrap_or(1).clamp(1, 10);
                let xs = x.to_string();
                let ys = y.to_string();
                let res = if is_wayland() && has_tool("ydotool") {
                    let mut last = run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys]);
                    let code = if is_right { "0xC1" } else { "0xC0" };
                    if last.is_ok() {
                        for _ in 0..count {
                            if STOP_REQUESTED.load(Ordering::SeqCst) {
                                last = Err("Automation halted by emergency stop signal.".to_string());
                                break;
                            }
                            last = run_cmd("ydotool", &["click", code]);
                            if last.is_err() { break; }
                        }
                    }
                    last
                } else {
                    let btn = if is_right { "3" } else { "1" };
                    let c_str = count.to_string();
                    run_cmd("xdotool", &["mousemove", "--", &xs, &ys, "click", "--repeat", &c_str, btn])
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => {
                        let code = if STOP_REQUESTED.load(Ordering::SeqCst) { "emergency_stop" } else { "unsupported" };
                        send_err(&mut stdout, &req.id, code, &e, false);
                    }
                }
            }
            "move_mouse" => {
                let (x, y) = match (req_coord(&req.params, "x"), req_coord(&req.params, "y")) {
                    (Ok(x), Ok(y)) => (x, y),
                    (Err(e), _) | (_, Err(e)) => {
                        send_err(&mut stdout, &req.id, "internal_error", &e, false);
                        continue;
                    }
                };
                let xs = x.to_string();
                let ys = y.to_string();
                let res = if is_wayland() && has_tool("ydotool") {
                    run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys])
                } else {
                    run_cmd("xdotool", &["mousemove", "--", &xs, &ys])
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "drag" => {
                let coords = (
                    req_coord(&req.params, "x1"),
                    req_coord(&req.params, "y1"),
                    req_coord(&req.params, "x2"),
                    req_coord(&req.params, "y2"),
                );
                let (x1v, y1v, x2v, y2v) = match coords {
                    (Ok(a), Ok(b), Ok(c), Ok(d)) => (a, b, c, d),
                    (Err(e), _, _, _) | (_, Err(e), _, _) | (_, _, Err(e), _) | (_, _, _, Err(e)) => {
                        send_err(&mut stdout, &req.id, "internal_error", &e, false);
                        continue;
                    }
                };
                let x1 = x1v.to_string();
                let y1 = y1v.to_string();
                let x2 = x2v.to_string();
                let y2 = y2v.to_string();
                let res = if is_wayland() && has_tool("ydotool") {
                    let r = run_cmd("ydotool", &["mousemove", "--absolute", "-x", &x1, "-y", &y1])
                        .and_then(|_| run_cmd("ydotool", &["click", "0x40"]))
                        .and_then(|_| run_cmd("ydotool", &["mousemove", "--absolute", "-x", &x2, "-y", &y2]));
                    let _ = run_cmd("ydotool", &["click", "0x80"]);
                    r
                } else {
                    run_cmd("xdotool", &["mousemove", "--", &x1, &y1, "mousedown", "1", "mousemove", "--", &x2, &y2, "mouseup", "1"])
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "scroll" => {
                let (x, y) = match (req_coord(&req.params, "x"), req_coord(&req.params, "y")) {
                    (Ok(x), Ok(y)) => (x, y),
                    (Err(e), _) | (_, Err(e)) => {
                        send_err(&mut stdout, &req.id, "internal_error", &e, false);
                        continue;
                    }
                };
                let xs = x.to_string();
                let ys = y.to_string();
                let dx = req.params["delta_x"].as_i64().unwrap_or(0);
                let dy = req.params["delta_y"].as_i64().unwrap_or(if dx == 0 { -120 } else { 0 });
                if dx == 0 && dy == 0 {
                    send_ok(&mut stdout, &req.id, json!({ "ok": true }));
                    continue;
                }
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(35).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if STOP_REQUESTED.load(Ordering::SeqCst) {
                        err_out = Some("Automation halted by emergency stop signal.".to_string());
                        break;
                    }
                    if is_wayland() && has_tool("ydotool") {
                        let _ = run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys]);
                        let wy = if dy == 0 { 0i64 } else {
                            let steps = ((dy.unsigned_abs() + 39) / 40).clamp(1, 50) as i64;
                            if dy < 0 { -steps } else { steps }
                        };
                        let wx = if dx == 0 { 0i64 } else {
                            let steps = ((dx.unsigned_abs() + 39) / 40).clamp(1, 50) as i64;
                            if dx < 0 { -steps } else { steps }
                        };
                        let wxs = wx.to_string();
                        let wys = wy.to_string();
                        if let Err(e) = run_cmd("ydotool", &["mousemove", "-w", "--", &wxs, &wys]) {
                            err_out = Some(e);
                            break;
                        }
                    } else {
                        if dy != 0 {
                            let btn = if dy < 0 { "5" } else { "4" };
                            let reps = ((dy.unsigned_abs() + 39) / 40).clamp(1, 50).to_string();
                            if let Err(e) = run_cmd("xdotool", &["mousemove", "--", &xs, &ys, "click", "--repeat", &reps, btn]) {
                                err_out = Some(e);
                                break;
                            }
                        }
                        if dx != 0 {
                            let btn = if dx < 0 { "6" } else { "7" };
                            let reps = ((dx.unsigned_abs() + 39) / 40).clamp(1, 50).to_string();
                            if let Err(e) = run_cmd("xdotool", &["mousemove", "--", &xs, &ys, "click", "--repeat", &reps, btn]) {
                                err_out = Some(e);
                                break;
                            }
                        }
                    }
                    if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => {
                        let code = if STOP_REQUESTED.load(Ordering::SeqCst) { "emergency_stop" } else { "unsupported" };
                        send_err(&mut stdout, &req.id, code, &e, false);
                    }
                }
            }
            "type_text" => {
                let text = match req.params["text"].as_str() {
                    Some(t) => t,
                    None => {
                        send_err(&mut stdout, &req.id, "internal_error", "type_text requires text string", false);
                        continue;
                    }
                };
                let clear = req.params["clear_first"].as_bool().unwrap_or(false);
                match type_text_lossless(text, clear) {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => {
                        let code = if STOP_REQUESTED.load(Ordering::SeqCst) { "emergency_stop" } else { "unsupported" };
                        send_err(&mut stdout, &req.id, code, &e, false);
                    }
                }
            }
            "press_key" => {
                let key = match req.params["key"].as_str().filter(|k| !k.trim().is_empty()) {
                    Some(k) => k,
                    None => {
                        send_err(&mut stdout, &req.id, "internal_error", "press_key requires non-empty key", false);
                        continue;
                    }
                };
                let modifiers: Vec<String> = req.params["modifiers"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(35).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if STOP_REQUESTED.load(Ordering::SeqCst) {
                        err_out = Some("Automation halted by emergency stop signal.".to_string());
                        break;
                    }
                    if let Err(e) = press_key_once(key, &modifiers) {
                        err_out = Some(e);
                        break;
                    }
                    if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => {
                        let code = if STOP_REQUESTED.load(Ordering::SeqCst) { "emergency_stop" } else { "unsupported" };
                        send_err(&mut stdout, &req.id, code, &e, false);
                    }
                }
            }
            "hotkey" => {
                let keys: Vec<String> = req.params["keys"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let mut mods: Vec<String> = Vec::new();
                let mut main_key: Option<String> = None;
                for k in keys {
                    if is_modifier_name(&k) {
                        mods.push(k);
                    } else if !k.trim().is_empty() {
                        main_key = Some(k);
                    }
                }
                let main_key = match main_key {
                    Some(k) => k,
                    None => {
                        send_err(&mut stdout, &req.id, "internal_error", "hotkey requires a non-modifier key", false);
                        continue;
                    }
                };
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(40).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if STOP_REQUESTED.load(Ordering::SeqCst) {
                        err_out = Some("Automation halted by emergency stop signal.".to_string());
                        break;
                    }
                    if let Err(e) = press_key_once(&main_key, &mods) {
                        err_out = Some(e);
                        break;
                    }
                    if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => {
                        let code = if STOP_REQUESTED.load(Ordering::SeqCst) { "emergency_stop" } else { "unsupported" };
                        send_err(&mut stdout, &req.id, code, &e, false);
                    }
                }
            }
            "screenshot" | "ocr" => {
                let app = req.params["app"].as_str().filter(|s| !s.trim().is_empty());
                let wid = req.params["window_id"].as_u64();
                let target = if app.is_some() || wid.is_some() {
                    match resolve_window(app, None, wid) {
                        Ok(t) => Some(t),
                        Err(e) => {
                            send_err(&mut stdout, &req.id, "window_not_found", &e, true);
                            continue;
                        }
                    }
                } else {
                    None
                };
                match capture_png(target.as_ref()) {
                    Ok(cap) => {
                        if req.method == "screenshot" {
                            let read_res = fs::read(&cap.path);
                            let _ = fs::remove_file(&cap.path);
                            match read_res {
                                Ok(bytes) => {
                                    let (w, h) = read_png_dimensions(&bytes);
                                    if w == 0 || h == 0 {
                                        send_err(&mut stdout, &req.id, "capture_error", "Captured screenshot PNG is empty or invalid.", true);
                                        continue;
                                    }
                                    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                                    send_ok(&mut stdout, &req.id, json!({
                                        "mime_type": "image/png",
                                        "data_base64": b64,
                                        "width": w,
                                        "height": h,
                                        "logical_bounds": { "x": cap.origin_x, "y": cap.origin_y, "width": w, "height": h },
                                        "scale_x": 1.0,
                                        "scale_y": 1.0,
                                        "app": cap.app,
                                        "window_id": cap.window_id
                                    }));
                                }
                                Err(e) => send_err(&mut stdout, &req.id, "capture_error", &format!("Failed to read screenshot: {}", e), true),
                            }
                        } else {
                            let res = run_tesseract_ocr(&cap.path, cap.origin_x, cap.origin_y);
                            let _ = fs::remove_file(&cap.path);
                            match res {
                                Ok(lines) => send_ok(&mut stdout, &req.id, json!({
                                    "app": cap.app,
                                    "window_id": cap.window_id,
                                    "lines": lines
                                })),
                                Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                            }
                        }
                    }
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "hud_show" | "hud_hide" | "release_keys" => {
                if req.method == "release_keys" {
                    release_all_keys();
                }
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "ax_snapshot" => {
                let max_depth = req.params["max_depth"].as_u64().unwrap_or(14).clamp(1, 64) as usize;
                let max_nodes = req.params["max_nodes"].as_u64().unwrap_or(150).clamp(1, 2000) as usize;
                match run_atspi_snapshot(req.params["app"].as_str(), max_depth, max_nodes) {
                    Ok(snap) => send_ok(&mut stdout, &req.id, snap),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            other => {
                send_err(&mut stdout, &req.id, "unsupported", &format!("Unknown method: {}", other), false);
            }
        }
    }

    release_all_keys();
    let _ = fs::remove_file(&pid_file);
}
