using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

namespace HandsDriverWin;

internal static class Win32Native
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    public const int WS_EX_LAYERED = 0x80000;
    public const int WS_EX_TRANSPARENT = 0x20;
    public const int WS_EX_TOPMOST = 0x8;
    public const int WS_EX_TOOLWINDOW = 0x80;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const uint WDA_EXCLUDEFROMCAPTURE = 0x11;
    public const int WH_KEYBOARD_LL = 13;
    public const int WM_KEYDOWN = 0x0100;
    public const int VK_ESCAPE = 0x1B;
    public const int LLKHF_LOWER_IL_INJECTED = 0x02;
    public const int LLKHF_INJECTED = 0x10;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx, dy;
        public uint mouseData, dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk, wScan;
        public uint dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}

internal static class WindowsBackend
{
    private static volatile bool _emergencyStopped;
    private static volatile bool _hudVisible;

    public static bool IsEmergencyStopped => _emergencyStopped;
    public static bool IsHudVisible => _hudVisible;
    public static void ResetStop() => _emergencyStopped = false;
    public static void MarkEmergencyStopped()
    {
        if (_hudVisible) _emergencyStopped = true;
    }

    public static void TriggerStop()
    {
        if (_hudVisible)
        {
            _emergencyStopped = true;
            ReleaseAllModifiers();
        }
    }

    public static void SetHudVisible(bool visible) => _hudVisible = visible;

    private static string? GetProcessNameSafe(uint pid)
    {
        if (pid == 0) return null;
        try
        {
            using var proc = Process.GetProcessById((int)pid);
            return proc.ProcessName;
        }
        catch
        {
            return null;
        }
    }

    public static string? GetForegroundAppName()
    {
        var fg = Win32Native.GetForegroundWindow();
        if (fg == IntPtr.Zero) return null;
        Win32Native.GetWindowThreadProcessId(fg, out var pid);
        return GetProcessNameSafe(pid);
    }

    public static void EnsureNotStopped()
    {
        if (_emergencyStopped)
            throw new DriverException("emergency_stop", "Automation halted by Esc emergency stop.");
    }

    public static List<WindowInfoDto> ListWindows(string? appFilter, bool includeMinimized)
    {
        var list = new List<WindowInfoDto>();
        var fg = Win32Native.GetForegroundWindow();
        var ownPid = Environment.ProcessId;
        var needle = appFilter?.Trim().ToLowerInvariant();

        Win32Native.EnumWindows((hWnd, _) =>
        {
            if (!Win32Native.IsWindowVisible(hWnd)) return true;
            var minimized = Win32Native.IsIconic(hWnd);
            if (minimized && !includeMinimized) return true;

            Win32Native.GetWindowThreadProcessId(hWnd, out var pid);
            if (pid == ownPid) return true;

            if (!Win32Native.GetWindowRect(hWnd, out var r)) return true;
            var w = r.Right - r.Left;
            var h = r.Bottom - r.Top;
            if (w < 24 || h < 24) return true;

            var sb = new StringBuilder(256);
            Win32Native.GetWindowText(hWnd, sb, sb.Capacity);
            var title = sb.ToString();

            string appName = GetProcessNameSafe(pid) ?? $"pid:{pid}";

            if (!string.IsNullOrEmpty(needle) && !appName.ToLowerInvariant().Contains(needle))
                return true;

            list.Add(new WindowInfoDto(
                WindowId: hWnd.ToInt64(),
                Pid: (int)pid,
                App: appName,
                Title: title,
                Bounds: new RectDto(r.Left, r.Top, w, h),
                IsFrontmost: hWnd == fg,
                IsMinimized: minimized
            ));
            return true;
        }, IntPtr.Zero);

        return list;
    }

    public static WindowInfoDto ResolveWindow(string? app, int? pid, long? windowId)
    {
        var wins = ListWindows(null, true);
        WindowInfoDto? target = null;
        if (windowId.HasValue) target = wins.FirstOrDefault(w => w.WindowId == windowId.Value);
        else if (pid.HasValue) target = wins.FirstOrDefault(w => w.Pid == pid.Value);
        else if (!string.IsNullOrWhiteSpace(app))
            target = wins.FirstOrDefault(w => w.App.Equals(app, StringComparison.OrdinalIgnoreCase))
                  ?? wins.FirstOrDefault(w => w.App.Contains(app, StringComparison.OrdinalIgnoreCase));
        else
            target = wins.FirstOrDefault(w => w.IsFrontmost) ?? wins.FirstOrDefault();

        if (target is null)
            throw new DriverException("window_not_found", "Requested Windows target window not found.", retryable: true);
        return target;
    }

    public static object FocusWindow(string? app, int? pid, long? windowId)
    {
        var target = ResolveWindow(app, pid, windowId);
        var hWnd = new IntPtr(target.WindowId);
        bool unminimized = false;
        if (Win32Native.IsIconic(hWnd))
        {
            Win32Native.ShowWindow(hWnd, 9);
            unminimized = true;
        }
        Win32Native.SetForegroundWindow(hWnd);
        bool isFrontmost = Win32Native.GetForegroundWindow() == hWnd;
        if (!isFrontmost)
        {
            Thread.Sleep(25);
            isFrontmost = Win32Native.GetForegroundWindow() == hWnd;
        }
        var fresh = ListWindows(null, true).FirstOrDefault(w => w.WindowId == target.WindowId) ?? target;
        return new
        {
            ok = true,
            app = fresh.App,
            pid = fresh.Pid,
            window_id = fresh.WindowId,
            title = fresh.Title,
            bounds = fresh.Bounds,
            is_frontmost = isFrontmost,
            unminimized,
            relaunched = false,
            detail = $"Focused {fresh.App} (#{fresh.WindowId})"
        };
    }

    public static object CaptureFocusState()
    {
        var fg = Win32Native.GetForegroundWindow();
        uint pid = 0;
        if (fg != IntPtr.Zero)
        {
            Win32Native.GetWindowThreadProcessId(fg, out pid);
        }
        Win32Native.GetCursorPos(out var pt);
        string? appName = GetProcessNameSafe(pid);
        return new
        {
            pid = pid > 0 ? (int?)pid : null,
            app = appName,
            window_id = fg != IntPtr.Zero ? (long?)fg.ToInt64() : null,
            cursor = new PointDto(pt.X, pt.Y)
        };
    }

    public static object RestoreFocusState(int? pid, string? app, long? windowId, PointDto? cursor)
    {
        if (windowId.HasValue || pid.HasValue || !string.IsNullOrWhiteSpace(app))
        {
            try { FocusWindow(app, pid, windowId); } catch { }
        }
        if (cursor is not null)
        {
            Win32Native.SetCursorPos((int)Math.Round(cursor.X), (int)Math.Round(cursor.Y));
        }
        return new { ok = true, detail = "Restored focus/cursor state" };
    }

    public static object Click(double x, double y, string button, int clickCount, bool restoreCursor)
    {
        EnsureNotStopped();
        Win32Native.GetCursorPos(out var prev);
        Win32Native.SetCursorPos((int)Math.Round(x), (int)Math.Round(y));

        bool isRight = string.Equals(button, "right", StringComparison.OrdinalIgnoreCase);
        uint downFlag = isRight ? 0x0008u : 0x0002u;
        uint upFlag = isRight ? 0x0010u : 0x0004u;
        int count = Math.Clamp(clickCount, 1, 10);

        for (int i = 0; i < count; i++)
        {
            EnsureNotStopped();
            SendMouseFlags(downFlag);
            Thread.Sleep(25);
            SendMouseFlags(upFlag);
            if (i + 1 < count) Thread.Sleep(40);
        }

        if (restoreCursor) Win32Native.SetCursorPos(prev.X, prev.Y);
        return new { ok = true, detail = $"Clicked ({(int)x}, {(int)y})" };
    }

    public static object MoveMouse(double x, double y)
    {
        EnsureNotStopped();
        Win32Native.SetCursorPos((int)Math.Round(x), (int)Math.Round(y));
        return new { ok = true };
    }

    public static object Drag(double x1, double y1, double x2, double y2, int durationMs)
    {
        EnsureNotStopped();
        int dur = Math.Clamp(durationMs, 60, 15000);
        Win32Native.SetCursorPos((int)Math.Round(x1), (int)Math.Round(y1));
        Thread.Sleep(20);
        SendMouseFlags(0x0002u);

        try
        {
            int steps = Math.Clamp(dur / 15, 8, 40);
            int delay = Math.Max(5, dur / steps);
            for (int i = 1; i <= steps; i++)
            {
                EnsureNotStopped();
                double t = i / (double)steps;
                Win32Native.SetCursorPos((int)Math.Round(x1 + (x2 - x1) * t), (int)Math.Round(y1 + (y2 - y1) * t));
                Thread.Sleep(delay);
            }
        }
        finally
        {
            SendMouseFlags(0x0004u);
        }
        return new { ok = true };
    }

    public static object Scroll(double x, double y, int deltaX, int deltaY, int repeat = 1, int delayMs = 35)
    {
        EnsureNotStopped();
        Win32Native.SetCursorPos((int)Math.Round(x), (int)Math.Round(y));
        int count = Math.Clamp(repeat, 1, 100);
        int delay = Math.Clamp(delayMs, 10, 1000);
        for (int i = 0; i < count; i++)
        {
            EnsureNotStopped();
            if (deltaY != 0)
            {
                var input = new Win32Native.INPUT[]
                {
                    new() { type = 0, U = new Win32Native.InputUnion { mi = new Win32Native.MOUSEINPUT { dwFlags = Win32Native.MOUSEEVENTF_WHEEL, mouseData = unchecked((uint)deltaY) } } }
                };
                Win32Native.SendInput(1, input, Marshal.SizeOf<Win32Native.INPUT>());
            }
            if (deltaX != 0)
            {
                var input = new Win32Native.INPUT[]
                {
                    new() { type = 0, U = new Win32Native.InputUnion { mi = new Win32Native.MOUSEINPUT { dwFlags = Win32Native.MOUSEEVENTF_HWHEEL, mouseData = unchecked((uint)deltaX) } } }
                };
                Win32Native.SendInput(1, input, Marshal.SizeOf<Win32Native.INPUT>());
            }
            if (i + 1 < count) Thread.Sleep(delay);
        }
        return new { ok = true, detail = $"Scrolled x{count}" };
    }

    public static object TypeTextLossless(string text, bool clearFirst)
    {
        EnsureNotStopped();
        if (clearFirst)
        {
            SendCombo(new ushort[] { 0x11 }, 0x41); // Ctrl+A
            Thread.Sleep(40);
            SendVk(0x08); // Backspace
            Thread.Sleep(40);
            EnsureNotStopped();
        }

        if (string.IsNullOrEmpty(text))
        {
            return new { ok = true, detail = clearFirst ? "Cleared field (empty text)" : "No text to type" };
        }

        string? backupText = null;
        bool hadText = false;
        bool hadAnyData = false;
        System.Windows.Forms.DataObject? backupData = null;
        uint seqAfterSet = 0;

        RunSta(() =>
        {
            var dobj = System.Windows.Forms.Clipboard.GetDataObject();
            if (dobj is not null)
            {
                var formats = dobj.GetFormats(false);
                hadAnyData = formats.Length > 0;
                if (System.Windows.Forms.Clipboard.ContainsText())
                {
                    hadText = true;
                    backupText = System.Windows.Forms.Clipboard.GetText();
                }
                else if (hadAnyData)
                {
                    var copy = new System.Windows.Forms.DataObject();
                    bool copiedAny = false;
                    foreach (var fmt in formats)
                    {
                        try
                        {
                            var val = dobj.GetData(fmt, false);
                            if (val is not null)
                            {
                                copy.SetData(fmt, false, val);
                                copiedAny = true;
                            }
                        }
                        catch
                        {
                            // Skip delayed or non-cloneable clipboard formats
                        }
                    }
                    if (copiedAny) backupData = copy;
                }
            }
            System.Windows.Forms.Clipboard.SetText(text);
            seqAfterSet = Win32Native.GetClipboardSequenceNumber();
        });

        try
        {
            EnsureNotStopped();
            Thread.Sleep(30);
            EnsureNotStopped();
            SendCombo(new ushort[] { 0x11 }, 0x56); // Ctrl+V
            Thread.Sleep(90);
        }
        finally
        {
            try
            {
                if (Win32Native.GetClipboardSequenceNumber() == seqAfterSet)
                {
                    RunSta(() =>
                    {
                        if (hadText && backupText is not null)
                        {
                            if (backupText.Length > 0) System.Windows.Forms.Clipboard.SetText(backupText);
                            else System.Windows.Forms.Clipboard.Clear();
                        }
                        else if (backupData is not null)
                        {
                            System.Windows.Forms.Clipboard.SetDataObject(backupData, true);
                        }
                        else if (!hadAnyData)
                        {
                            System.Windows.Forms.Clipboard.Clear();
                        }
                    });
                }
            }
            catch
            {
                // Best-effort clipboard restore must not mask the primary error
            }
        }

        return new { ok = true, detail = $"Typed {text.Length} chars via lossless clipboard" };
    }

    public static object PressKey(string key, List<string> modifiers, int repeat = 1, int delayMs = 35)
    {
        EnsureNotStopped();
        ushort vk = MapVirtualKey(key);
        var modVks = modifiers.Select(MapModifierKey).Where(m => m != 0).ToArray();
        int count = Math.Clamp(repeat, 1, 100);
        int delay = Math.Clamp(delayMs, 15, 1000);
        for (int i = 0; i < count; i++)
        {
            EnsureNotStopped();
            SendCombo(modVks, vk);
            if (i + 1 < count) Thread.Sleep(delay);
        }
        return new { ok = true, detail = $"Pressed {key}{(count > 1 ? $" x{count}" : "")}" };
    }

    public static object Hotkey(List<string> keys, int repeat = 1, int delayMs = 40)
    {
        EnsureNotStopped();
        var mods = new List<string>();
        string? main = null;
        foreach (var k in keys)
        {
            var low = k.ToLowerInvariant();
            if (low is "ctrl" or "control" or "cmd" or "command" or "meta" or "win" or "super" or "alt" or "option" or "shift")
                mods.Add(low);
            else
                main = low;
        }
        if (main is null) throw new DriverException("unsupported", "hotkey requires a non-modifier key");
        return PressKey(main, mods, repeat, delayMs);
    }

    public static async Task<object> CaptureAndOcrAsync(string? app, long? windowId, bool runOcr, int maxWidth, bool annotate)
    {
        WindowInfoDto? target = null;
        if (windowId.HasValue || !string.IsNullOrWhiteSpace(app))
        {
            var wins = ListWindows(null, true);
            target = windowId.HasValue
                ? wins.FirstOrDefault(w => w.WindowId == windowId.Value)
                : wins.FirstOrDefault(w => w.App.Equals(app, StringComparison.OrdinalIgnoreCase))
                    ?? wins.FirstOrDefault(w => w.App.Contains(app!, StringComparison.OrdinalIgnoreCase));
            if (target is null)
                throw new DriverException("window_not_found", "Requested Windows target window not found.", retryable: true);
        }

        Rectangle rect;
        Bitmap bmp;
        if (target is not null)
        {
            rect = new Rectangle((int)target.Bounds.X, (int)target.Bounds.Y, (int)target.Bounds.Width, (int)target.Bounds.Height);
            bmp = new Bitmap(Math.Max(1, rect.Width), Math.Max(1, rect.Height), PixelFormat.Format32bppArgb);
            using var g = Graphics.FromImage(bmp);
            var hdc = g.GetHdc();
            try
            {
                Win32Native.PrintWindow(new IntPtr(target.WindowId), hdc, 2);
            }
            finally
            {
                g.ReleaseHdc(hdc);
            }
        }
        else
        {
            rect = System.Windows.Forms.Screen.PrimaryScreen?.Bounds ?? new Rectangle(0, 0, 1920, 1080);
            bmp = new Bitmap(rect.Width, rect.Height, PixelFormat.Format32bppArgb);
            using var g = Graphics.FromImage(bmp);
            g.CopyFromScreen(rect.Location, Point.Empty, rect.Size);
        }

        using (bmp)
        {
            var ocrLines = (runOcr || annotate) ? await RecognizeWinRtOcrAsync(bmp, rect) : new List<dynamic>();

            if (runOcr)
            {
                return new { app = target?.App, window_id = target?.WindowId, lines = ocrLines };
            }

            Bitmap output = bmp;
            try
            {
                if (maxWidth > 0 && bmp.Width > maxWidth)
                {
                    var h = Math.Max(1, (int)Math.Round(bmp.Height * (maxWidth / (double)bmp.Width)));
                    output = new Bitmap(bmp, new Size(maxWidth, h));
                }

                double scaleX = rect.Width > 0 ? output.Width / (double)rect.Width : 1.0;
                double scaleY = rect.Height > 0 ? output.Height / (double)rect.Height : 1.0;

                List<object>? marks = annotate ? new List<object>() : null;
                if (annotate && marks is not null && ocrLines.Count > 0)
                {
                    using var g = Graphics.FromImage(output);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    using var pen = new Pen(Color.FromArgb(220, 235, 130, 16), 1.5f);
                    using var fill = new SolidBrush(Color.FromArgb(230, 235, 130, 16));
                    using var font = new Font("Segoe UI", 9f, FontStyle.Bold);

                    int idx = 0;
                    foreach (var line in ocrLines.Take(80))
                    {
                        idx++;
                        RectDto b = line.bounds;
                        PointDto c = line.center;
                        float rx = (float)((b.X - rect.X) * scaleX);
                        float ry = (float)((b.Y - rect.Y) * scaleY);
                        float rw = Math.Max(12f, (float)(b.Width * scaleX));
                        float rh = Math.Max(12f, (float)(b.Height * scaleY));
                        g.DrawRectangle(pen, rx, ry, rw, rh);
                        g.FillRectangle(fill, rx, Math.Max(0, ry - 2), 20, 15);
                        g.DrawString(idx.ToString(), font, Brushes.White, rx + 2, Math.Max(0, ry - 2));

                        marks.Add(new
                        {
                            @ref = $"@m{idx}",
                            index = idx,
                            source = "ocr",
                            role = "OCRText",
                            label = (string)line.text,
                            bounds = b,
                            center = c
                        });
                    }
                }

                using var outMs = new MemoryStream();
                output.Save(outMs, ImageFormat.Png);
                var b64 = Convert.ToBase64String(outMs.ToArray());
                var width = output.Width;
                var height = output.Height;

                return new
                {
                    mime_type = "image/png",
                    data_base64 = b64,
                    width,
                    height,
                    logical_bounds = new RectDto(rect.X, rect.Y, rect.Width, rect.Height),
                    scale_x = scaleX,
                    scale_y = scaleY,
                    app = target?.App,
                    window_id = target?.WindowId,
                    marks
                };
            }
            finally
            {
                if (!ReferenceEquals(output, bmp)) output.Dispose();
            }
        }
    }

    private static async Task<List<dynamic>> RecognizeWinRtOcrAsync(Bitmap bmp, Rectangle rect)
    {
        using var ms = new MemoryStream();
        bmp.Save(ms, ImageFormat.Png);
        ms.Position = 0;
        using var ras = ms.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(ras);
        using var sbmp = await decoder.GetSoftwareBitmapAsync();
        var engine = OcrEngine.TryCreateFromUserProfileLanguages();
        if (engine is null) return new List<dynamic>();

        var ocrRes = await engine.RecognizeAsync(sbmp);
        var lines = new List<dynamic>();
        foreach (var line in ocrRes.Lines)
        {
            if (line.Words.Count == 0) continue;
            var minX = line.Words.Min(w => w.BoundingRect.X);
            var minY = line.Words.Min(w => w.BoundingRect.Y);
            var maxX = line.Words.Max(w => w.BoundingRect.X + w.BoundingRect.Width);
            var maxY = line.Words.Max(w => w.BoundingRect.Y + w.BoundingRect.Height);
            var bx = rect.X + minX;
            var by = rect.Y + minY;
            var bw = maxX - minX;
            var bh = maxY - minY;
            lines.Add(new
            {
                text = line.Text,
                confidence = 0.95,
                bounds = new RectDto(bx, by, bw, bh),
                center = new PointDto(Math.Round(bx + bw / 2), Math.Round(by + bh / 2))
            });
        }
        return lines;
    }

    public static void ReleaseAllModifiers()
    {
        ushort[] mods = [0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5];
        var inputs = mods.Select(vk => new Win32Native.INPUT
        {
            type = 1,
            U = new Win32Native.InputUnion { ki = new Win32Native.KEYBDINPUT { wVk = vk, dwFlags = 0x0002 } }
        }).ToArray();
        Win32Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Win32Native.INPUT>());
    }

    private static ushort MapModifierKey(string mod) => mod.ToLowerInvariant() switch
    {
        "ctrl" or "control" => 0x11,
        "alt" or "option" => 0x12,
        "shift" => 0x10,
        "cmd" or "command" or "meta" or "win" or "super" => 0x5B,
        _ => 0
    };

    private static ushort MapVirtualKey(string key)
    {
        var low = key.ToLowerInvariant();
        if (low.Length == 1)
        {
            char c = char.ToUpperInvariant(low[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return c;
        }
        return low switch
        {
            "enter" or "return" => 0x0D,
            "tab" => 0x09,
            "space" => 0x20,
            "backspace" => 0x08,
            "delete" or "forwarddelete" => 0x2E,
            "escape" or "esc" => 0x1B,
            "left" => 0x25,
            "up" => 0x26,
            "right" => 0x27,
            "down" => 0x28,
            "home" => 0x24,
            "end" => 0x23,
            "pageup" => 0x21,
            "pagedown" => 0x22,
            "f1" => 0x70, "f2" => 0x71, "f3" => 0x72, "f4" => 0x73,
            "f5" => 0x74, "f6" => 0x75, "f7" => 0x76, "f8" => 0x77,
            "f9" => 0x78, "f10" => 0x79, "f11" => 0x7A, "f12" => 0x7B,
            "-" or "minus" => 0xBD,
            "=" or "equal" or "equals" => 0xBB,
            "[" or "bracketleft" => 0xDB,
            "]" or "bracketright" => 0xDD,
            "\\" or "backslash" => 0xDC,
            ";" or "semicolon" => 0xBA,
            "'" or "quote" or "apostrophe" => 0xDE,
            "," or "comma" => 0xBC,
            "." or "period" => 0xBE,
            "/" or "slash" => 0xBF,
            "`" or "grave" or "backquote" => 0xC0,
            _ => throw new DriverException("unsupported", $"Unknown Windows key: {key}")
        };
    }

    private static void SendMouseFlags(uint flags)
    {
        var input = new Win32Native.INPUT[]
        {
            new() { type = 0, U = new Win32Native.InputUnion { mi = new Win32Native.MOUSEINPUT { dwFlags = flags } } }
        };
        Win32Native.SendInput(1, input, Marshal.SizeOf<Win32Native.INPUT>());
    }

    private static void SendVk(ushort vk) => SendCombo(Array.Empty<ushort>(), vk);

    private static void SendCombo(ushort[] modifiers, ushort vk)
    {
        var list = new List<Win32Native.INPUT>();
        foreach (var m in modifiers)
            list.Add(new Win32Native.INPUT { type = 1, U = new Win32Native.InputUnion { ki = new Win32Native.KEYBDINPUT { wVk = m } } });
        list.Add(new Win32Native.INPUT { type = 1, U = new Win32Native.InputUnion { ki = new Win32Native.KEYBDINPUT { wVk = vk } } });
        list.Add(new Win32Native.INPUT { type = 1, U = new Win32Native.InputUnion { ki = new Win32Native.KEYBDINPUT { wVk = vk, dwFlags = 0x0002 } } });
        for (int i = modifiers.Length - 1; i >= 0; i--)
            list.Add(new Win32Native.INPUT { type = 1, U = new Win32Native.InputUnion { ki = new Win32Native.KEYBDINPUT { wVk = modifiers[i], dwFlags = 0x0002 } } });
        Win32Native.SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf<Win32Native.INPUT>());
    }

    private static void RunSta(Action action)
    {
        Exception? caught = null;
        var t = new Thread(() => { try { action(); } catch (Exception ex) { caught = ex; } });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        if (caught is not null) throw caught;
    }
}
