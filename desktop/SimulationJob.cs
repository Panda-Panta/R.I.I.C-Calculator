using System.ComponentModel;
using System.Diagnostics;
using System.Text;

namespace RIIC_Calculator.Desktop;

internal sealed class SimulationJob
{
    private const string ProgressPrefix = "RIIC_PROGRESS ";
    private readonly object _gate = new();
    private Process? _process;
    private volatile bool _cancelled;
    private volatile string? _progress;

    public bool Cancelled => _cancelled;
    public string? Progress => _progress;

    // Cancellation also runs during window disposal. Synchronize with Start
    // so the process cannot be launched after the last shutdown callback.
    public void Cancel()
    {
        lock (_gate)
        {
            _cancelled = true;
            if (_process != null) Stop(_process);
        }
    }

    private static void Stop(Process process)
    {
        try
        {
            // --desktop runs one simulation in this process and spawns no children.
            if (!process.HasExited) process.Kill();
        }
        catch (InvalidOperationException) { }
        catch (Win32Exception) when (process.HasExited) { }
    }

    public async Task<(MemoryStream? Report, string Error)> RunAsync(MemoryStream input)
    {
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = Path.Combine(AppContext.BaseDirectory, "riic-simulator.exe"),
                WorkingDirectory = AppContext.BaseDirectory,
                ArgumentList = { "--desktop" },
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = Encoding.UTF8
            }
        };

        lock (_gate)
        {
            if (_cancelled) return (null, "仿真已取消。");
            process.Start();
            _process = process;
        }

        try
        {
            // Rust reads stdin through EOF. Drain diagnostics concurrently and
            // return the binary stream directly without re-encoding the report.
            var errors = ReadErrorsAsync(process.StandardError);
            await using (var stdin = process.StandardInput)
            {
                input.Position = 0;
                await input.CopyToAsync(stdin.BaseStream);
            }

            var report = new MemoryStream();
            await process.StandardOutput.BaseStream.CopyToAsync(report);
            await process.WaitForExitAsync();
            var detail = await errors;
            if (process.ExitCode != 0 || report.Length == 0)
                return (null, detail.Length > 0 ? detail : "仿真程序未返回有效报告。");
            report.Position = 0;
            return (report, "");
        }
        finally
        {
            lock (_gate)
            {
                _process = null;
                Stop(process);
            }
        }
    }

    private async Task<string> ReadErrorsAsync(StreamReader reader)
    {
        var errors = new StringBuilder();
        while (await reader.ReadLineAsync() is { } line)
        {
            if (line.StartsWith(ProgressPrefix, StringComparison.Ordinal))
                _progress = line[ProgressPrefix.Length..];
            else if (errors.Length < 4096)
                errors.Append(line, 0, Math.Min(line.Length, 4096 - errors.Length)).AppendLine();
        }
        return errors.ToString().Trim();
    }
}
