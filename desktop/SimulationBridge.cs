using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Web.WebView2.Core;

namespace RIIC_Calculator.Desktop;

// WebView2 owns the request, deferral and response on the UI thread. Only
// ordinary managed buffers and the individual job cross to the worker thread.
internal sealed class SimulationBridge : IDisposable
{
    private const string Origin = "https://app.riic";
    // Virtual-host folder mapping serves /__riic/* as files before a
    // WebResourceRequested handler can see them. Register a local-only scheme.
    private const string Scheme = "riic-local";
    private const string Prefix = Scheme + "://simulation/__riic/";
    public static CoreWebView2EnvironmentOptions EnvironmentOptions()
    {
        var registration = new CoreWebView2CustomSchemeRegistration(Scheme)
        {
            HasAuthorityComponent = true, TreatAsSecure = true
        };
        registration.AllowedOrigins.Add(Origin);
        return new CoreWebView2EnvironmentOptions(customSchemeRegistrations: [registration]);
    }

    private const int MaxInputBytes = 64 * 1024 * 1024;
    private readonly CoreWebView2 _view;
    private readonly Dictionary<Guid, SimulationJob> _jobs = new();
    // A main-page cancel can overtake a worker fetch. Remember only a small
    // number of those one-use IDs, never the request or its workspace.
    private readonly Queue<Guid> _earlyCancels = new();
    private bool _disposed;

    public SimulationBridge(CoreWebView2 view)
    {
        _view = view;
        view.AddWebResourceRequestedFilter(Prefix + "*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        view.WebResourceRequested += OnRequest;
        view.NavigationStarting += OnNavigation;
        view.ProcessFailed += OnProcessFailed;
    }

    private void OnNavigation(object? sender, CoreWebView2NavigationStartingEventArgs args) => CancelAll();

    private void OnProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs args)
    {
        if (args.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited
            or CoreWebView2ProcessFailedKind.RenderProcessExited)
            CancelAll();
    }

    private void CancelAll()
    {
        foreach (var job in _jobs.Values) job.Cancel();
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        CancelAll();
        _view.WebResourceRequested -= OnRequest;
        _view.NavigationStarting -= OnNavigation;
        _view.ProcessFailed -= OnProcessFailed;
    }

    private async void OnRequest(object? sender, CoreWebView2WebResourceRequestedEventArgs args)
    {
        try
        {
            using var deferral = args.GetDeferral();
            CoreWebView2WebResourceResponse response;
            try
            {
                response = await DispatchAsync(args.Request);
            }
            catch (Exception)
            {
                // Never expose host paths, exception details or process arguments to the page.
                response = Error(422, "Unprocessable Entity", "无法运行仿真，请检查桌面程序及仿真组件是否完整。");
            }
            args.Response = response;
        }
        catch (Exception ex) when (_disposed || ex is COMException or InvalidOperationException)
        {
            // The initiating page or worker may have closed before the deferral completed.
        }
    }

    private async Task<CoreWebView2WebResourceResponse> DispatchAsync(CoreWebView2WebResourceRequest request)
    {
        var headers = request.Headers;
        if (_disposed || !_view.Source.StartsWith(Origin + "/", StringComparison.Ordinal)
            || !headers.Contains("Origin") || headers.GetHeader("Origin") != Origin)
            return Error(403, "Forbidden", "请求来源无效。");
        if (request.Method == "OPTIONS")
            return Reply(204, "No Content", "text/plain", null);
        if (request.Method != "POST")
            return Error(405, "Method Not Allowed", "仅支持 POST。");
        if (request.Uri is not (Prefix + "simulate" or Prefix + "progress" or Prefix + "cancel"))
            return Error(404, "Not Found", "未知仿真接口。");
        if (!headers.Contains("Content-Type")
            || !string.Equals(headers.GetHeader("Content-Type"), "application/json", StringComparison.OrdinalIgnoreCase))
            return Error(415, "Unsupported Media Type", "仅支持 JSON。");

        var key = headers.Contains("X-RIIC-Job") ? headers.GetHeader("X-RIIC-Job") : "";
        if (key.Length != 36 || !Guid.TryParseExact(key, "D", out var id) || request.Content is not { } body)
            return Error(400, "Bad Request", "缺少有效任务编号或请求内容。");

        if (request.Uri != Prefix + "simulate")
        {
            var control = new byte[3];
            if (body.ReadAtLeast(control, control.Length, throwOnEndOfStream: false) != 2
                || control[0] != '{' || control[1] != '}')
                return Error(400, "Bad Request", "控制请求内容无效。");

            if (_jobs.TryGetValue(id, out var active))
            {
                if (request.Uri == Prefix + "cancel") active.Cancel();
                else if (!active.Cancelled && active.Progress is { } json)
                    return Reply(200, "OK", "application/json", Utf8(json));
            }
            else if (request.Uri == Prefix + "cancel")
            {
                if (_earlyCancels.Count == 32) _earlyCancels.Dequeue();
                _earlyCancels.Enqueue(id);
            }
            return Reply(204, "No Content", "application/json", null);
        }

        if (_earlyCancels.Contains(id))
            return Error(422, "Unprocessable Entity", "仿真已取消。");
        if (_jobs.ContainsKey(id))
            return Error(409, "Conflict", "该仿真任务已在运行。");
        if (_jobs.Count >= 2)
            return Error(429, "Too Many Requests", "仍有两项仿真正在运行，请稍后重试。");

        var job = new SimulationJob();
        _jobs.Add(id, job);
        try
        {
            using var input = new MemoryStream();
            var buffer = new byte[64 * 1024];
            int sinceYield = 0;
            while (!job.Cancelled)
            {
                // The incoming COM stream belongs to WebView2's UI thread.
                int count = body.Read(buffer, 0, buffer.Length);
                if (count == 0) break;
                if (input.Length + count > MaxInputBytes)
                    return Error(413, "Payload Too Large", "仿真请求超过 64 MiB。");
                input.Write(buffer, 0, count);
                sinceYield += count;
                if (sinceYield >= 512 * 1024)
                {
                    sinceYield = 0;
                    await Task.Yield();
                }
            }

            var (report, error) = await Task.Run(() => job.RunAsync(input));
            if (job.Cancelled)
                return Error(422, "Unprocessable Entity", "仿真已取消。");
            if (report == null)
                return Error(422, "Unprocessable Entity", error);
            return Reply(200, "OK", "application/octet-stream", report);
        }
        catch (IOException) when (job.Cancelled)
        {
            return Error(422, "Unprocessable Entity", "仿真已取消。");
        }
        finally
        {
            _jobs.Remove(id);
        }
    }

    private static MemoryStream Utf8(string text) => new(Encoding.UTF8.GetBytes(text), writable: false);

    private CoreWebView2WebResourceResponse Error(int status, string reason, string text) =>
        Reply(status, reason, "text/plain; charset=utf-8", Utf8(text));

    private CoreWebView2WebResourceResponse Reply(int status, string reason, string type, Stream? body) =>
        _view.Environment.CreateWebResourceResponse(body, status, reason,
            $"Access-Control-Allow-Origin: {Origin}\r\nAccess-Control-Allow-Methods: POST\r\n" +
            "Access-Control-Allow-Headers: Content-Type, X-RIIC-Job\r\nAccess-Control-Max-Age: 600\r\n" +
            $"Content-Type: {type}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff");
}
