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

const DRIVER_VERSION: &str = "0.6.2";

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

fn list_windows(app_filter: Option<&str>) -> Result<Value, String> {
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

fn type_text_lossless(text: &str, clear_first: bool) -> Result<(), String> {
    if clear_first {
        let _ = run_cmd("xdotool", &["key", "ctrl+a", "BackSpace"]);
        thread::sleep(Duration::from_millis(40));
    }

    if has_tool("xclip") {
        let backup = run_cmd("xclip", &["-selection", "clipboard", "-o"]).ok();
        pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], text)?;
        thread::sleep(Duration::from_millis(30));
        run_cmd("xdotool", &["key", "--clearmodifiers", "ctrl+v"])?;
        thread::sleep(Duration::from_millis(80));
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("xclip", &["-selection", "clipboard", "-i"], &prev);
        }
        return Ok(());
    }

    if has_tool("wl-copy") && has_tool("wl-paste") {
        let backup = run_cmd("wl-paste", &["-n"]).ok();
        pipe_to_cmd("wl-copy", &[], text)?;
        thread::sleep(Duration::from_millis(30));
        let _ = run_cmd("xdotool", &["key", "--clearmodifiers", "ctrl+v"]);
        thread::sleep(Duration::from_millis(80));
        if let Some(prev) = backup {
            let _ = pipe_to_cmd("wl-copy", &[], &prev);
        }
        return Ok(());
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
        "cmd" | "command" | "meta" | "super" => "Super_L".to_string(),
        "ctrl" | "control" => "ctrl".to_string(),
        "alt" | "option" => "alt".to_string(),
        "shift" => "shift".to_string(),
        other => other.to_string(),
    }
}

fn capture_png(window_id: Option<u64>) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let path = env::temp_dir().join(format!("agy-hands-linux-{}.png", ts));
    let p_str = path.to_string_lossy().to_string();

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
    Err("No screenshot tool found (install imagemagick `import`, `scrot`, or `grim`).".to_string())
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
                let display = env::var("WAYLAND_DISPLAY")
                    .ok()
                    .map(|_| "wayland")
                    .or_else(|| env::var("DISPLAY").ok().map(|_| "x11"))
                    .unwrap_or("headless");
                let mut caps = vec!["ndjson_v1"];
                if has_tool("xdotool") { caps.push("x11_input"); }
                if has_tool("wmctrl") { caps.push("window_list"); }
                if has_tool("xclip") || has_tool("wl-copy") { caps.push("lossless_clipboard"); }
                if has_tool("import") || has_tool("scrot") || has_tool("grim") { caps.push("window_screenshot"); }
                if has_tool("tesseract") { caps.push("tesseract_ocr"); }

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
                let res = if let Some(wid) = req.params["window_id"].as_u64() {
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
                let btn = if req.params["button"].as_str() == Some("right") { "3" } else { "1" };
                let count = req.params["click_count"].as_u64().unwrap_or(1).to_string();
                let xs = x.to_string();
                let ys = y.to_string();
                match run_cmd("xdotool", &["mousemove", &xs, &ys, "click", "--repeat", &count, btn]) {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
                }
            }
            "move_mouse" => {
                let xs = (req.params["x"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                let ys = (req.params["y"].as_f64().unwrap_or(0.0).round() as i64).to_string();
                match run_cmd("xdotool", &["mousemove", &xs, &ys]) {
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
                let btn = if dy < 0 { "5" } else { "4" };
                let reps = ((dy.abs() / 40).max(1)).to_string();
                match run_cmd("xdotool", &["mousemove", &xs, &ys, "click", "--repeat", &reps, btn]) {
                    Ok(_) => send_ok(&mut stdout, &req.id, json!({ "ok": true })),
                    Err(e) => send_err(&mut stdout, &req.id, "unsupported", &e, false),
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
                let key = map_x11_key(req.params["key"].as_str().unwrap_or("Return"));
                let mut combo: Vec<String> = req.params["modifiers"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str()).map(map_x11_key).collect())
                    .unwrap_or_default();
                combo.push(key);
                let joined = combo.join("+");
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(35).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if let Err(e) = run_cmd("xdotool", &["key", "--clearmodifiers", &joined]) {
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
                let joined = req.params["keys"]
                    .as_array()
                    .map(|arr| arr.iter().filter_map(|v| v.as_str()).map(map_x11_key).collect::<Vec<_>>().join("+"))
                    .unwrap_or_default();
                let repeat = req.params["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
                let delay = req.params["delay_ms"].as_u64().unwrap_or(40).clamp(15, 1000);
                let mut err_out: Option<String> = None;
                for i in 0..repeat {
                    if let Err(e) = run_cmd("xdotool", &["key", "--clearmodifiers", &joined]) {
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
            "screenshot" => {
                match capture_png(req.params["window_id"].as_u64()) {
                    Ok(path) => {
                        let bytes = fs::read(&path).unwrap_or_default();
                        let _ = fs::remove_file(&path);
                        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                        send_ok(&mut stdout, &req.id, json!({
                            "mime_type": "image/png",
                            "data_base64": b64,
                            "width": 0,
                            "height": 0,
                            "logical_bounds": { "x": 0, "y": 0, "width": 0, "height": 0 },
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
                send_err(
                    &mut stdout,
                    &req.id,
                    "unsupported",
                    "Linux AT-SPI2 AX tree is planned; hands_observe automatically falls back to native OCR/screenshot.",
                    false,
                );
            }
            other => {
                send_err(&mut stdout, &req.id, "unsupported", &format!("Unknown method: {}", other), false);
            }
        }
    }

    let _ = fs::remove_file(&pid_file);
}
