use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DRIVER_VERSION: &str = "0.7.2";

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

fn has_tool(name: &str) -> bool {
    Command::new("which")
        .arg(name)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn run_cmd(program: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(program)
        .args(args)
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
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {}", program, e))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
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
    if is_wayland() {
        if has_tool("hyprctl") {
            if let Ok(res) = list_windows_hyprland(app_filter) {
                return Ok(res);
            }
        }
        if has_tool("swaymsg") {
            if let Ok(res) = list_windows_sway(app_filter) {
                return Ok(res);
            }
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
        } else {
            let _ = run_cmd("xdotool", &["key", "ctrl+a", "BackSpace"]);
        }
        thread::sleep(Duration::from_millis(40));
    }

    if is_wayland() && has_tool("wl-copy") && has_tool("wl-paste") {
        let backup = run_cmd("wl-paste", &["-n"]).ok();
        pipe_to_cmd("wl-copy", &[], text)?;
        thread::sleep(Duration::from_millis(30));
        send_paste_shortcut()?;
        thread::sleep(Duration::from_millis(80));
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("wl-copy", &[], &prev);
        }
        return Ok(());
    }

    if has_tool("xclip") {
        let backup = run_cmd("xclip", &["-selection", "clipboard", "-o"]).ok();
        pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], text)?;
        thread::sleep(Duration::from_millis(30));
        send_paste_shortcut()?;
        thread::sleep(Duration::from_millis(80));
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], &prev);
        }
        return Ok(());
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
        "cmd" | "command" | "meta" | "super" => "Super_L".to_string(),
        "ctrl" | "control" => "ctrl".to_string(),
        "alt" | "option" => "alt".to_string(),
        "shift" => "shift".to_string(),
        other => other.to_string(),
    }
}

fn press_key_once(key: &str, modifiers: &[String]) -> Result<(), String> {
    if is_wayland() && has_tool("wtype") {
        let mut args: Vec<String> = Vec::new();
        for m in modifiers {
            let wm = match m.to_lowercase().as_str() {
                "ctrl" | "control" => "ctrl",
                "alt" | "option" => "alt",
                "shift" => "shift",
                "cmd" | "command" | "meta" | "super" => "logo",
                _ => continue,
            };
            args.push("-M".to_string());
            args.push(wm.to_string());
        }
        let mapped = map_x11_key(key);
        if mapped.len() == 1 {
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
                "cmd" | "command" | "meta" | "super" => "logo",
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
    run_cmd("xdotool", &["key", "--clearmodifiers", &joined]).map(|_| ())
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

fn capture_png(window_id: Option<u64>) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let path = env::temp_dir().join(format!("agy-hands-linux-{}.png", ts));
    let p_str = path.to_string_lossy().to_string();

    if is_wayland() && has_tool("grim") {
        run_cmd("grim", &[&p_str])?;
        return Ok(path);
    }
    if has_tool("import") {
        let wid_str = window_id
            .map(|w| format!("0x{:x}", w))
            .unwrap_or_else(|| "root".to_string());
        run_cmd("import", &["-window", &wid_str, &p_str])?;
        return Ok(path);
    }
    if has_tool("grim") {
        run_cmd("grim", &[&p_str])?;
        return Ok(path);
    }
    if has_tool("scrot") {
        run_cmd("scrot", &[&p_str])?;
        return Ok(path);
    }
    Err("No screenshot tool found (install `grim` on Wayland, or imagemagick `import` / `scrot` on X11).".to_string())
}

fn run_tesseract_ocr(png_path: &PathBuf) -> Result<Vec<Value>, String> {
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
        if cols.len() < 12 {
            continue;
        }
        let text = cols[11].trim();
        if text.is_empty() {
            continue;
        }
        let x: f64 = cols[6].parse().unwrap_or(0.0);
        let y: f64 = cols[7].parse().unwrap_or(0.0);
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
interactive = {"push button","toggle button","text","entry","password text","check box","radio button","menu item","link","page tab","combo box","slider","table cell","list item"}

def walk(obj, depth, path):
    global truncated
    if len(nodes) >= max_nodes:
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
                "actions": ["press"] if actions else [],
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
    let pid_file = env::temp_dir().join(format!("antigravity-hands-driver-{}.pid", std::process::id()));
    let _ = fs::write(&pid_file, format!("{}\n", std::process::id()));

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut emergency_stopped = false;

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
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

        match req.method.as_str() {
            "health" => {
                let display = if is_wayland() {
                    "wayland"
                } else if env::var("DISPLAY").is_ok() {
                    "x11"
                } else {
                    "headless"
                };
                let mut caps = vec!["ndjson_v1", "native_repeat"];
                if has_tool("xdotool") { caps.push("x11_input"); }
                if has_tool("wtype") || has_tool("ydotool") { caps.push("wayland_input"); }
                if has_tool("wmctrl") || has_tool("hyprctl") || has_tool("swaymsg") { caps.push("window_list"); }
                if has_tool("xclip") || has_tool("wl-copy") { caps.push("lossless_clipboard"); }
                if has_tool("import") || has_tool("scrot") || has_tool("grim") { caps.push("window_screenshot"); }
                if has_tool("tesseract") { caps.push("tesseract_ocr"); }
                if has_tool("python3") { caps.push("atspi2_bridge"); }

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
                    "emergency_stopped": emergency_stopped
                }));
            }
            "reset_stop" => {
                emergency_stopped = false;
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "list_windows" => {
                match list_windows(req.params["app"].as_str()) {
                    Ok(res) => send_ok(&mut stdout, &req.id, res),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "focus_app" => {
                let res = if is_wayland() && has_tool("hyprctl") {
                    if let Some(wid) = req.params["window_id"].as_u64() {
                        run_cmd("hyprctl", &["dispatch", "focuswindow", &format!("address:0x{:x}", wid)])
                    } else if let Some(app) = req.params["app"].as_str() {
                        run_cmd("hyprctl", &["dispatch", "focuswindow", &format!("class:{}", app)])
                    } else {
                        Err("focus_app requires app or window_id".to_string())
                    }
                } else if is_wayland() && has_tool("swaymsg") {
                    if let Some(wid) = req.params["window_id"].as_u64() {
                        run_cmd("swaymsg", &[&format!("[con_id={}] focus", wid)])
                    } else if let Some(app) = req.params["app"].as_str() {
                        run_cmd("swaymsg", &[&format!("[app_id=\"{}\"] focus", app)])
                    } else {
                        Err("focus_app requires app or window_id".to_string())
                    }
                } else if let Some(wid) = req.params["window_id"].as_u64() {
                    run_cmd("xdotool", &["windowactivate", &wid.to_string()])
                } else if let Some(app) = req.params["app"].as_str() {
                    run_cmd("wmctrl", &["-a", app])
                } else {
                    Err("focus_app requires app or window_id".to_string())
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "window_not_found", &e, true),
                }
            }
            "capture_focus_state" => {
                let wid = run_cmd("xdotool", &["getactivewindow"]).ok().and_then(|s| s.trim().parse::<u64>().ok());
                send_ok(&mut stdout, &req.id, json!({ "pid": wid }));
            }
            "restore_focus_state" => {
                if let Some(wid) = req.params["pid"].as_u64() {
                    let _ = run_cmd("xdotool", &["windowactivate", &wid.to_string()]);
                }
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "click" => {
                let x = req.params["x"].as_f64().unwrap_or(0.0).round() as i64;
                let y = req.params["y"].as_f64().unwrap_or(0.0).round() as i64;
                let is_right = req.params["button"].as_str() == Some("right");
                let count = req.params["click_count"].as_u64().unwrap_or(1).clamp(1, 3);
                let xs = x.to_string();
                let ys = y.to_string();
                let res = if is_wayland() && has_tool("ydotool") {
                    let _ = run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys]);
                    let code = if is_right { "0xC1" } else { "0xC0" };
                    let mut last = Ok(String::new());
                    for _ in 0..count {
                        last = run_cmd("ydotool", &["click", code]);
                    }
                    last
                } else {
                    let btn = if is_right { "3" } else { "1" };
                    let c_str = count.to_string();
                    run_cmd("xdotool", &["mousemove", &xs, &ys, "click", "--repeat", &c_str, btn])
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "move_mouse" => {
                let xs = (req.params["x"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let ys = (req.params["y"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let res = if is_wayland() && has_tool("ydotool") {
                    run_cmd("ydotool", &["mousemove", "--absolute", "-x", &xs, "-y", &ys])
                } else {
                    run_cmd("xdotool", &["mousemove", &xs, &ys])
                };
                match res {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "drag" => {
                let x1 = (req.params["x1"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let y1 = (req.params["y1"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let x2 = (req.params["x2"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let y2 = (req.params["y2"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                match run_cmd("xdotool", &["mousemove", &x1, &y1, "mousedown", "1", "mousemove", &x2, &y2, "mouseup", "1"]) {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "scroll" => {
                let xs = (req.params["x"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let ys = (req.params["y"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let dy = req.params["delta_y"].as_i64().unwrap_or(-120);
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 60);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(35).clamp(15, 1000);
                let btn = if dy < 0 { "5" } else { "4" };
                let reps = ((dy.abs() / 40).max(1)).to_string();
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if let Err(e) = run_cmd("xdotool", &["mousemove", &xs, &ys, "click", "--repeat", &reps, btn]) {
                        err_out = Some(e);
                        break;
                    }
                    if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "type_text" => {
                let text = req.params["text"].as_str().unwrap_or("");
                let clear = req.params["clear_first"].as_bool().unwrap_or(false);
                match type_text_lossless(text, clear) {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "press_key" => {
                let key = req.params["key"].as_str().unwrap_or("Return");
                let modifiers: Vec<String> = req.params["modifiers"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(35).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if let Err(e) = press_key_once(key, &modifiers) {
                        err_out = Some(e);
                        break;
                    }
                    if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "hotkey" => {
                let keys: Vec<String> = req.params["keys"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(40).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                if let Some((last_key, mods)) = keys.split_last() {
                    for i in 0..repeat {
                        if let Err(e) = press_key_once(last_key, mods) {
                            err_out = Some(e);
                            break;
                        }
                        if i + 1 < repeat { thread::sleep(Duration::from_millis(delay)); }
                    }
                }
                match err_out {
                    None => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Some(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "screenshot" => {
                match capture_png(req.params["window_id"].as_u64()) {
                    Ok(path) => {
                        let bytes = fs::read(&path).unwrap_or_default();
                        let _ = fs::remove_file(&path);
                        let (w, h) = read_png_dimensions(&bytes);
                        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                        send_ok(&mut stdout, &req.id, json!({
                            "mime_type": "image/png",
                            "data_base64": b64,
                            "width": w,
                            "height": h,
                            "logical_bounds": { "x": 0, "y": 0, "width": w, "height": h },
                            "scale_x": 1.0,
                            "scale_y": 1.0
                        }));
                    }
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "ocr" => {
                match capture_png(req.params["window_id"].as_u64()) {
                    Ok(path) => {
                        let res = run_tesseract_ocr(&path);
                        let _ = fs::remove_file(&path);
                        match res {
                            Ok(lines) => send_ok(&mut stdout, &req.id, json!({ "lines": lines })),
                            Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                        }
                    }
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "hud_show" | "hud_hide" | "release_keys" => {
                if req.method == "release_keys" {
                    let _ = run_cmd("xdotool", &["keyup", "Shift_L", "Control_L", "Alt_L", "Super_L"]);
                }
                send_ok(&mut stdout, &req.id, json!({ "ok": true }));
            }
            "ax_snapshot" => {
                let max_depth = req.params["max_depth"].as_u64().unwrap_or(14) as usize;
                let max_nodes = req.params["max_nodes"].as_u64().unwrap_or(150) as usize;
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

    let _ = fs::remove_file(&pid_file);
}
