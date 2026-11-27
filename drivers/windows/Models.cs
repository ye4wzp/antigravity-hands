using System.Text.Json;
using System.Text.Json.Serialization;

namespace HandsDriverWin;

public sealed record DriverRequest(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("method")] string Method,
    [property: JsonPropertyName("params")] JsonElement? Params
);

public sealed record DriverErrorPayload(
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("retryable")] bool Retryable
);

public sealed record DriverSuccessResponse(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("result")] object Result
);

public sealed record DriverErrorResponse(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("error")] DriverErrorPayload Error
);

public sealed record RectDto(
    [property: JsonPropertyName("x")] double X,
    [property: JsonPropertyName("y")] double Y,
    [property: JsonPropertyName("width")] double Width,
    [property: JsonPropertyName("height")] double Height
);

public sealed record PointDto(
    [property: JsonPropertyName("x")] double X,
    [property: JsonPropertyName("y")] double Y
);

public sealed record WindowInfoDto(
    [property: JsonPropertyName("window_id")] long WindowId,
    [property: JsonPropertyName("pid")] int Pid,
    [property: JsonPropertyName("app")] string App,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("bounds")] RectDto Bounds,
    [property: JsonPropertyName("is_frontmost")] bool IsFrontmost,
    [property: JsonPropertyName("is_minimized")] bool IsMinimized
);

public sealed record AxNodeDto(
    [property: JsonPropertyName("ref")] string Ref,
    [property: JsonPropertyName("role")] string Role,
    [property: JsonPropertyName("label")] string Label,
    [property: JsonPropertyName("value")] string? Value,
    [property: JsonPropertyName("enabled")] bool Enabled,
    [property: JsonPropertyName("focused")] bool Focused,
    [property: JsonPropertyName("is_secure")] bool IsSecure,
    [property: JsonPropertyName("bounds")] RectDto Bounds,
    [property: JsonPropertyName("actions")] List<string> Actions,
    [property: JsonPropertyName("path")] List<int> Path
);

public sealed class DriverException : Exception
{
    public string Code { get; }
    public bool Retryable { get; }

    public DriverException(string code, string message, bool retryable = false) : base(message)
    {
        Code = code;
        Retryable = retryable;
    }
}
