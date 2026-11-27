using System.Windows.Automation;

namespace HandsDriverWin;

internal static class UiaEngine
{
    private static readonly HashSet<ControlType> InteractiveTypes = new()
    {
        ControlType.Button,
        ControlType.Edit,
        ControlType.CheckBox,
        ControlType.RadioButton,
        ControlType.ComboBox,
        ControlType.MenuItem,
        ControlType.Hyperlink,
        ControlType.TabItem,
        ControlType.Slider,
        ControlType.ListItem,
        ControlType.TreeItem,
        ControlType.DataItem,
        ControlType.Document
    };

    public static object TakeSnapshot(string? app, long? windowId, int maxDepth, int maxNodes)
    {
        var target = WindowsBackend.ResolveWindow(app, null, windowId);
        var root = AutomationElement.FromHandle(new IntPtr(target.WindowId));
        if (root is null)
            throw new DriverException("window_not_found", "Could not attach UIAutomation to target window.", retryable: true);

        var nodes = new List<AxNodeDto>();
        bool truncated = false;
        int refIdx = 0;
        var walker = TreeWalker.ControlViewWalker;

        void Walk(AutomationElement el, int depth, List<int> path)
        {
            if (nodes.Count >= maxNodes)
            {
                truncated = true;
                return;
            }
            if (depth > maxDepth) return;

            try
            {
                var current = el.Current;
                var rect = current.BoundingRectangle;
                bool hasGeom = !rect.IsEmpty && rect.Width > 1 && rect.Height > 1 && !double.IsInfinity(rect.X);
                bool isSecure = current.IsPassword;
                var ctrlType = current.ControlType;
                string role = ctrlType.ProgrammaticName.Replace("ControlType.", "");
                string label = (current.Name ?? "").Trim();
                string? value = null;

                var actions = new List<string>();
                if (!isSecure)
                {
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out _))
                        actions.Add("invoke");
                    if (el.TryGetCurrentPattern(ValuePattern.Pattern, out var valObj) && valObj is ValuePattern vp)
                    {
                        value = vp.Current.Value;
                        if (!vp.Current.IsReadOnly) actions.Add("set_value");
                    }
                }

                bool isInteractive = InteractiveTypes.Contains(ctrlType) || actions.Contains("invoke");
                bool isText = ctrlType == ControlType.Text && !string.IsNullOrEmpty(label);

                if (hasGeom && (isInteractive || isText))
                {
                    refIdx++;
                    nodes.Add(new AxNodeDto(
                        Ref: $"@e{refIdx}",
                        Role: isSecure ? "PasswordBox" : role,
                        Label: label.Length > 160 ? label[..160] : label,
                        Value: isSecure ? null : (value is { Length: > 240 } ? value[..240] : value),
                        Enabled: current.IsEnabled,
                        Focused: current.HasKeyboardFocus,
                        IsSecure: isSecure,
                        Bounds: new RectDto(rect.X, rect.Y, rect.Width, rect.Height),
                        Actions: actions,
                        Path: new List<int>(path)
                    ));
                }

                int childIndex = 0;
                var child = walker.GetFirstChild(el);
                while (child is not null)
                {
                    if (nodes.Count >= maxNodes)
                    {
                        truncated = true;
                        break;
                    }
                    var nextPath = new List<int>(path) { childIndex };
                    Walk(child, depth + 1, nextPath);
                    child = walker.GetNextSibling(child);
                    childIndex++;
                }
            }
            catch (ElementNotAvailableException)
            {
                // Transient UI element vanished mid-walk; skip cleanly
            }
        }

        Walk(root, 0, new List<int>());

        return new
        {
            app = target.App,
            pid = target.Pid,
            window_id = target.WindowId,
            window_title = target.Title,
            window_bounds = target.Bounds,
            nodes,
            truncated
        };
    }

    public static object PerformAction(int pid, long? windowId, List<int> path, string action, string? value)
    {
        WindowsBackend.EnsureNotStopped();
        var target = WindowsBackend.ResolveWindow(null, pid, windowId);
        var current = AutomationElement.FromHandle(new IntPtr(target.WindowId));
        if (current is null)
            throw new DriverException("window_not_found", "Could not resolve UIA root window.", retryable: true);

        var walker = TreeWalker.ControlViewWalker;
        foreach (var step in path)
        {
            var child = walker.GetFirstChild(current);
            for (int i = 0; i < step && child is not null; i++)
            {
                child = walker.GetNextSibling(child);
            }
            if (child is null)
                throw new DriverException("element_not_found", "UIA element path is stale.", retryable: true);
            current = child;
        }

        if (current.Current.IsPassword)
            throw new DriverException("secure_field_refused", "Refused UIA action on password field.");

        switch (action)
        {
            case "press":
            case "invoke":
                if (current.TryGetCurrentPattern(InvokePattern.Pattern, out var invObj) && invObj is InvokePattern inv)
                {
                    inv.Invoke();
                    return new { ok = true, detail = "uia_invoke" };
                }
                throw new DriverException("element_not_found", "Element does not support UIA InvokePattern.", retryable: true);

            case "set_value":
                if (value is null)
                    throw new DriverException("internal_error", "Missing value for set_value.");
                if (current.TryGetCurrentPattern(ValuePattern.Pattern, out var valObj) && valObj is ValuePattern vp && !vp.Current.IsReadOnly)
                {
                    vp.SetValue(value);
                    return new { ok = true, detail = "uia_set_value" };
                }
                throw new DriverException("element_not_found", "Element does not support writable UIA ValuePattern.", retryable: true);

            case "focus":
                current.SetFocus();
                return new { ok = true, detail = "uia_focus" };

            default:
                throw new DriverException("unsupported", $"Unsupported UIA action: {action}");
        }
    }
}
