using System.Runtime.InteropServices;
using System.Text.Json;

namespace HandsDriverWin;

public static class Program
{
    private const string DriverVersion = "0.5.1";

    public static async Task Main()
    {
        Console.InputEncoding = System.Text.Encoding.UTF8;
        Console.OutputEncoding = System.Text.Encoding.UTF8;

        WinHudController.Shared.Start();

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

        string? Str(string name) =>
            p.HasValue && p.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString() : null;

        int? IntVal(string name) =>
            p.HasValue && p.Value.TryGetProperty(name, out var v) && v.TryGetInt32(out var i) ? i : null;

        long? LongVal(string name) =>
            p.HasValue && p.Value.TryGetProperty(name, out var v) && v.TryGetInt64(out var l) ? l : null;

        double? DblVal(string name) =>
            p.HasValue && p.Value.TryGetProperty(name, out var v) && v.TryGetDouble(out var d) ? d : null;

        bool BoolVal(string name, bool def = false) =>
            p.HasValue && p.Value.TryGetProperty(name, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False)
                ? v.GetBoolean() : def;

        List<string> StrList(string name)
        {
            var res = new List<string>();
            if (p.HasValue && p.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in v.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.String && item.GetString() is string s) res.Add(s);
            }
            return res;
        }

        List<int> IntList(string name)
        {
            var res = new List<int>();
            if (p.HasValue && p.Value.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in v.EnumerateArray())
                    if (item.TryGetInt32(out var i)) res.Add(i);
            }
            return res;
        }

        RectDto? ParseRect(string name)
        {
            if (!p.HasValue || !p.Value.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object)
                return null;
            if (v.TryGetProperty("x", out var x) && v.TryGetProperty("y", out var y) &&
                v.TryGetProperty("width", out var w) && v.TryGetProperty("height", out var h))
            {
                return new RectDto(x.GetDouble(), y.GetDouble(), w.GetDouble(), h.GetDouble());
            }
            return null;
        }

        PointDto? ParsePoint(string name)
        {
            if (!p.HasValue || !p.Value.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object)
                return null;
            if (v.TryGetProperty("x", out var x) && v.TryGetProperty("y", out var y))
                return new PointDto(x.GetDouble(), y.GetDouble());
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
                    "winrt_ocr", "lossless_clipboard", "hud_glow", "esc_abort"
                },
                emergency_stopped = WindowsBackend.IsEmergencyStopped
            },
            "reset_stop" => ResetAndReturn(),
            "list_windows" => new { windows = WindowsBackend.ListWindows(Str("app"), BoolVal("include_minimized")) },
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
            "restore_focus_state" => WindowsBackend.RestoreFocusState(IntVal("pid"), Str("app"), ParsePoint("cursor")),
            "screenshot" => await WindowsBackend.CaptureAndOcrAsync(
                Str("app"), LongVal("window_id"), false, IntVal("max_width") ?? 1280, BoolVal("annotate")
            ),
            "ocr" => await WindowsBackend.CaptureAndOcrAsync(Str("app"), LongVal("window_id"), true, 0, false),
            "click" => WindowsBackend.Click(
                DblVal("x") ?? throw new DriverException("internal_error", "click requires x"),
                DblVal("y") ?? throw new DriverException("internal_error", "click requires y"),
                Str("button") ?? "left",
                IntVal("click_count") ?? 1,
                BoolVal("restore_cursor")
            ),
            "move_mouse" => WindowsBackend.MoveMouse(DblVal("x") ?? 0, DblVal("y") ?? 0),
            "drag" => WindowsBackend.Drag(DblVal("x1") ?? 0, DblVal("y1") ?? 0, DblVal("x2") ?? 0, DblVal("y2") ?? 0, IntVal("duration_ms") ?? 250),
            "scroll" => WindowsBackend.Scroll(DblVal("x") ?? 0, DblVal("y") ?? 0, IntVal("delta_x") ?? 0, IntVal("delta_y") ?? -120, IntVal("repeat") ?? 1, IntVal("delay_ms") ?? 35),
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
