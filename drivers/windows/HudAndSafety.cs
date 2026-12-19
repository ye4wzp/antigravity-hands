using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

namespace HandsDriverWin;

internal sealed class ClickThroughOverlayForm : System.Windows.Forms.Form
{
    protected override System.Windows.Forms.CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= Win32Native.WS_EX_LAYERED
                        | Win32Native.WS_EX_TRANSPARENT
                        | Win32Native.WS_EX_TOPMOST
                        | Win32Native.WS_EX_TOOLWINDOW
                        | Win32Native.WS_EX_NOACTIVATE;
            return cp;
        }
    }

    protected override bool ShowWithoutActivation => true;

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // Hide HUD from PrintWindow / DXGI / ScreenCapture so vision models never see overlay artifacts
        Win32Native.SetWindowDisplayAffinity(Handle, Win32Native.WDA_EXCLUDEFROMCAPTURE);
    }
}

internal sealed class WinHudController
{
    public static readonly WinHudController Shared = new();

    private Thread? _uiThread;
    private System.Windows.Forms.Form? _dispatcherForm;
    private ClickThroughOverlayForm? _glowForm;
    private ClickThroughOverlayForm? _pillForm;
    private System.Windows.Forms.Label? _pillLabel;
    private IntPtr _kbHook = IntPtr.Zero;
    private Win32Native.LowLevelKeyboardProc? _kbProc;
    private readonly ManualResetEventSlim _ready = new(false);
    private readonly object _startLock = new();

    private WinHudController() { }

    public void Start()
    {
        lock (_startLock)
        {
            if (_uiThread is not null) return;
            _uiThread = new Thread(RunUiLoop) { IsBackground = true };
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.Start();
        }
        _ready.Wait(3000);
    }

    private void RunUiLoop()
    {
        _dispatcherForm = new System.Windows.Forms.Form
        {
            ShowInTaskbar = false,
            WindowState = System.Windows.Forms.FormWindowState.Minimized,
            Opacity = 0
        };
        _ = _dispatcherForm.Handle;

        _glowForm = new ClickThroughOverlayForm
        {
            FormBorderStyle = System.Windows.Forms.FormBorderStyle.None,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = Color.Magenta,
            TransparencyKey = Color.Magenta,
            StartPosition = System.Windows.Forms.FormStartPosition.Manual
        };
        _glowForm.Paint += (_, e) =>
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using var pen = new Pen(Color.FromArgb(235, 56, 189, 248), 4f);
            e.Graphics.DrawRectangle(pen, 2, 2, _glowForm.Width - 5, _glowForm.Height - 5);
        };

        _pillForm = new ClickThroughOverlayForm
        {
            FormBorderStyle = System.Windows.Forms.FormBorderStyle.None,
            ShowInTaskbar = false,
            TopMost = true,
            BackColor = Color.FromArgb(22, 24, 30),
            Opacity = 0.90,
            Size = new Size(420, 34),
            StartPosition = System.Windows.Forms.FormStartPosition.Manual
        };
        _pillLabel = new System.Windows.Forms.Label
        {
            Dock = System.Windows.Forms.DockStyle.Fill,
            ForeColor = Color.White,
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular),
            TextAlign = ContentAlignment.MiddleCenter,
            Text = "Antigravity Hands"
        };
        _pillForm.Controls.Add(_pillLabel);

        _kbProc = KeyboardHookCallback;

        _ready.Set();
        System.Windows.Forms.Application.Run();
    }

    private void InstallKeyboardHook()
    {
        if (_kbHook == IntPtr.Zero && _kbProc is not null)
        {
            _kbHook = Win32Native.SetWindowsHookEx(Win32Native.WH_KEYBOARD_LL, _kbProc, IntPtr.Zero, 0);
        }
    }

    private void UninstallKeyboardHook()
    {
        if (_kbHook != IntPtr.Zero)
        {
            Win32Native.UnhookWindowsHookEx(_kbHook);
            _kbHook = IntPtr.Zero;
        }
    }

    private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && wParam == (IntPtr)Win32Native.WM_KEYDOWN && WindowsBackend.IsHudVisible && !WindowsBackend.IsEmergencyStopped)
        {
            int vkCode = Marshal.ReadInt32(lParam, 0);
            int flags = Marshal.ReadInt32(lParam, 8);
            bool injected = (flags & (Win32Native.LLKHF_INJECTED | Win32Native.LLKHF_LOWER_IL_INJECTED)) != 0;
            if (vkCode == Win32Native.VK_ESCAPE && !injected)
            {
                // Flip the volatile flag immediately; run SendInput/unhook/hide asynchronously off the LL hook callback
                WindowsBackend.MarkEmergencyStopped();
                InvokeUi(() =>
                {
                    UninstallKeyboardHook();
                    WindowsBackend.ReleaseAllModifiers();
                    WindowsBackend.SetHudVisible(false);
                    _glowForm?.Hide();
                    _pillForm?.Hide();
                });
            }
        }
        return Win32Native.CallNextHookEx(_kbHook, nCode, wParam, lParam);
    }

    public void Show(RectDto? bounds, string status, string state)
    {
        Start();
        WindowsBackend.SetHudVisible(true);
        InvokeUi(() =>
        {
            if (state != "stopped" && !WindowsBackend.IsEmergencyStopped)
                InstallKeyboardHook();
            else
                UninstallKeyboardHook();

            if (_pillForm is not null && _pillLabel is not null)
            {
                var screen = System.Windows.Forms.Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
                _pillForm.Location = new Point(screen.Left + (screen.Width - _pillForm.Width) / 2, screen.Top + 12);
                _pillLabel.Text = $"Antigravity Hands · {status}";
                _pillForm.BackColor = state == "stopped"
                    ? Color.FromArgb(145, 28, 28)
                    : Color.FromArgb(22, 24, 30);
                if (!_pillForm.Visible) _pillForm.Show();
            }

            if (_glowForm is not null)
            {
                if (bounds is not null && bounds.Width > 20 && bounds.Height > 20)
                {
                    _glowForm.Bounds = new Rectangle(
                        (int)Math.Round(bounds.X) - 4,
                        (int)Math.Round(bounds.Y) - 4,
                        (int)Math.Round(bounds.Width) + 8,
                        (int)Math.Round(bounds.Height) + 8
                    );
                    if (!_glowForm.Visible) _glowForm.Show();
                    _glowForm.Invalidate();
                }
                else
                {
                    _glowForm.Hide();
                }
            }
        });
    }

    public void Hide()
    {
        WindowsBackend.SetHudVisible(false);
        InvokeUi(() =>
        {
            UninstallKeyboardHook();
            _glowForm?.Hide();
            _pillForm?.Hide();
        });
    }

    public void Shutdown()
    {
        InvokeUi(() =>
        {
            UninstallKeyboardHook();
            _glowForm?.Close();
            _pillForm?.Close();
            System.Windows.Forms.Application.ExitThread();
        });
    }

    private void InvokeUi(Action action)
    {
        if (_dispatcherForm is null || !_dispatcherForm.IsHandleCreated) return;
        try { _dispatcherForm.BeginInvoke(action); } catch { /* shutting down */ }
    }
}
