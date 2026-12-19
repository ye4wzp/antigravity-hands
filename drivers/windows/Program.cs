using System.Runtime.InteropServices;
using System.Text.Json;

namespace HandsDriverWin;

public static class Program
{
    private const string DriverVersion = "0.8.2";

    public static async Task Main()
    {
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);

        string? line;
        while ((line = await Console.In.ReadLineAsync()) is not null)
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0) continue;

            DriverRequest? req;
            try
            {
                req = JsonSerializer.Deserialize<DriverRequest>(trimmed);
                if (req is null) continue;
            }
            catch
            {
                await Console.Error.WriteLineAsync("[antigravity-hands-win] Invalid JSON line");
                continue;
            }

            try
            {
                var result = await DispatchAsync(req);
                var envelope = new DriverSuccessResponse(req.Id, true, result);
                await Console.Out.WriteLineAsync(JsonSerializer.Serialize(envelope));
            }
            catch (DriverException ex)
            {
                var err = new DriverErrorResponse(req.Id, false, new DriverErrorPayload(ex.Code, ex.Message, ex.Retryable));
                await Console.Out.WriteLineAsync(JsonSerializer.Serialize(err));
            }
            catch (Exception ex)
            {
                var err = new DriverErrorResponse(req.Id, false, new DriverErrorPayload("internal_error", ex.Message, false));
                await Console.Out.WriteLineAsync(JsonSerializer.Serialize(err));
            }
            await Console.Out.FlushAsync();
        }

        WindowsBackend.ReleaseAllModifiers();
        WinHudController.Shared.Shutdown();
    }

    private static async Task<object> DispatchAsync(DriverRequest req)
    {
        var p = req.Params;
        bool hasObj = p.HasValue && p.Value.ValueKind == JsonValueKind.Object;

        string? Str(string name) =>
            hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString() : null;

        int? IntVal(string name) =>
            hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i)
                ? i : null;

        long? LongVal(string name) =>
            hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var l)
                ? l : null;

        double? DblVal(string name) =>
            hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var d) && double.IsFinite(d)
                ? d : null;

        bool BoolVal(string name, bool def = false) =>
            hasObj && p!.Value.TryGetProperty(name, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False)
                ? v.GetBoolean() : def;

        List<string> StrList(string name)
        {
            var res = new List<string>();
            if (hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in v.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.String && item.GetString() is string s) res.Add(s);
            }
            return res;
        }

        List<int> IntList(string name)
        {
            var res = new List<int>();
            if (hasObj && p!.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in v.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out var i)) res.Add(i);
            }
            return res;
        }

        RectDto? ParseRect(string name)
        {
            if (!hasObj || !p!.Value.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object)
                return null;
            if (v.TryGetProperty("x", out var x) && x.ValueKind == JsonValueKind.Number && x.TryGetDouble(out var xv) && double.IsFinite(xv) &&
                v.TryGetProperty("y", out var y) && y.ValueKind == JsonValueKind.Number && y.TryGetDouble(out var yv) && double.IsFinite(yv) &&
                v.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number && w.TryGetDouble(out var wv) && double.IsFinite(wv) &&
                v.TryGetProperty("height", out var h) && h.ValueKind == JsonValueKind.Number && h.TryGetDouble(out var hv) && double.IsFinite(hv))
            {
                return new RectDto(xv, yv, wv, hv);
            }
            return null;
        }

        PointDto? ParsePoint(string name)
        {
            if (!hasObj || !p!.Value.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object)
                return null;
            if (v.TryGetProperty("x", out var x) && x.ValueKind == JsonValueKind.Number && x.TryGetDouble(out var xv) && double.IsFinite(xv) &&
                v.TryGetProperty("y", out var y) && y.ValueKind == JsonValueKind.Number && y.TryGetDouble(out var yv) && double.IsFinite(yv))
                return new PointDto(xv, yv);
            return null;
        }

        return req.Method switch
        {
            "health" => new
            {
                driver = "windows-dotnet",
                version = DriverVersion,
                os = "win32",
                arch = RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant(),
                os_version = Environment.OSVersion.VersionString,
                permissions = new { accessibility = true, screen_recording = true },
                capabilities = new[]
                {
                    "ax_tree", "background_ax", "window_screenshot", "som_annotate",
                    "winrt_ocr", "lossless_clipboard", "hud_glow", "esc_abort", "native_repeat"
                },
                emergency_stopped = WindowsBackend.IsEmergencyStopped,
                rss_mb = Math.Round(Environment.WorkingSet / 1_048_576.0, 1)
            },
            "reset_stop" => ResetAndReturn(),
            "list_windows" => new
            {
                windows = WindowsBackend.ListWindows(Str("app"), BoolVal("include_minimized")),
                frontmost_app = WindowsBackend.GetForegroundAppName()
            },
            "ax_snapshot" => UiaEngine.TakeSnapshot(Str("app"), LongVal("window_id"), IntVal("max_depth") ?? 20, IntVal("max_nodes") ?? 200),
            "ax_action" => UiaEngine.PerformAction(
                IntVal("pid") ?? throw new DriverException("internal_error", "ax_action requires pid"),
                LongVal("window_id"),
                IntList("path"),
                Str("action") ?? "press",
                Str("value")
            ),
            "focus_app" => WindowsBackend.FocusWindow(Str("app"), IntVal("pid"), LongVal("window_id")),
            "capture_focus_state" => WindowsBackend.CaptureFocusState(),
            "restore_focus_state" => WindowsBackend.RestoreFocusState(IntVal("pid"), Str("app"), LongVal("window_id"), ParsePoint("cursor")),
            "screenshot" => await WindowsBackend.CaptureAndOcrAsync(
                Str("app"), LongVal("window_id"), false, IntVal("max_width") ?? 1024, BoolVal("annotate")
            ),
            "ocr" => await WindowsBackend.CaptureAndOcrAsync(Str("app"), LongVal("window_id"), true, 0, false),
            "click" => WindowsBackend.Click(
                DblVal("x") ?? throw new DriverException("internal_error", "click requires x"),
                DblVal("y") ?? throw new DriverException("internal_error", "click requires y"),
                Str("button") ?? "left",
                IntVal("click_count") ?? 1,
                BoolVal("restore_cursor")
            ),
            "move_mouse" => WindowsBackend.MoveMouse(
                DblVal("x") ?? throw new DriverException("internal_error", "move_mouse requires x"),
                DblVal("y") ?? throw new DriverException("internal_error", "move_mouse requires y")
            ),
            "drag" => WindowsBackend.Drag(
                DblVal("x1") ?? throw new DriverException("internal_error", "drag requires x1"),
                DblVal("y1") ?? throw new DriverException("internal_error", "drag requires y1"),
                DblVal("x2") ?? throw new DriverException("internal_error", "drag requires x2"),
                DblVal("y2") ?? throw new DriverException("internal_error", "drag requires y2"),
                IntVal("duration_ms") ?? 250
            ),
            "scroll" => WindowsBackend.Scroll(
                DblVal("x") ?? throw new DriverException("internal_error", "scroll requires x"),
                DblVal("y") ?? throw new DriverException("internal_error", "scroll requires y"),
                IntVal("delta_x") ?? 0,
                IntVal("delta_y") ?? ((IntVal("delta_x") ?? 0) == 0 ? -120 : 0),
                IntVal("repeat") ?? 1,
                IntVal("delay_ms") ?? 35
            ),
            "type_text" => WindowsBackend.TypeTextLossless(Str("text") ?? "", BoolVal("clear_first")),
            "press_key" => WindowsBackend.PressKey(Str("key") ?? throw new DriverException("internal_error", "press_key requires key"), StrList("modifiers"), IntVal("repeat") ?? 1, IntVal("delay_ms") ?? 35),
            "hotkey" => WindowsBackend.Hotkey(StrList("keys"), IntVal("repeat") ?? 1, IntVal("delay_ms") ?? 40),
            "hud_show" => ShowHudAndReturn(ParseRect("bounds"), Str("status") ?? "Working...", Str("state") ?? "working"),
            "hud_hide" => HideHudAndReturn(),
            "release_keys" => ReleaseAndReturn(),
            _ => throw new DriverException("unsupported", $"Unknown Windows driver method \"{req.Method}\".")
        };
    }

    private static object ResetAndReturn()
    {
        WindowsBackend.ResetStop();
        return new { ok = true, detail = "Emergency stop reset" };
    }

    private static object ShowHudAndReturn(RectDto? bounds, string status, string state)
    {
        WinHudController.Shared.Show(bounds, status, state);
        return new { ok = true, detail = "HUD shown" };
    }

    private static object HideHudAndReturn()
    {
        WinHudController.Shared.Hide();
        return new { ok = true, detail = "HUD hidden" };
    }

    private static object ReleaseAndReturn()
    {
        WindowsBackend.ReleaseAllModifiers();
        WinHudController.Shared.Hide();
        return new { ok = true, detail = "Released modifiers & hid HUD" };
    }
}
