param(
  [string]$RootDir = (Join-Path $PSScriptRoot "..\app"),
  [int]$PreferredPort = 18923,
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$ResolvedRoot = (Resolve-Path $RootDir).Path

if (-not (Test-Path (Join-Path $ResolvedRoot "index.html"))) {
  Write-Host "[错误] 未找到前端入口文件：$ResolvedRoot\index.html" -ForegroundColor Red
  exit 1
}

$serverCode = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

public sealed class LocalOfflineHttpServer
{
    private readonly string _root;
    private readonly TcpListener _listener;
    private volatile bool _running = true;

    private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        { ".html", "text/html; charset=utf-8" },
        { ".htm", "text/html; charset=utf-8" },
        { ".js", "application/javascript; charset=utf-8" },
        { ".mjs", "application/javascript; charset=utf-8" },
        { ".css", "text/css; charset=utf-8" },
        { ".json", "application/json; charset=utf-8" },
        { ".svg", "image/svg+xml" },
        { ".png", "image/png" },
        { ".jpg", "image/jpeg" },
        { ".jpeg", "image/jpeg" },
        { ".ico", "image/x-icon" },
        { ".wasm", "application/wasm" },
        { ".gz", "application/octet-stream" },
        { ".bcmap", "application/octet-stream" },
        { ".pfb", "application/octet-stream" },
        { ".ttf", "font/ttf" },
        { ".woff", "font/woff" },
        { ".woff2", "font/woff2" },
        { ".pdf", "application/pdf" },
        { ".txt", "text/plain; charset=utf-8" }
    };

    public int Port { get; private set; }

    public LocalOfflineHttpServer(string rootDir, int port)
    {
        _root = Path.GetFullPath(rootDir);
        if (!_root.EndsWith(Path.DirectorySeparatorChar.ToString()))
        {
            _root += Path.DirectorySeparatorChar;
        }
        _listener = new TcpListener(IPAddress.Loopback, port);
        _listener.Start();
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
    }

    public void Run()
    {
        while (_running)
        {
            TcpClient client;
            try
            {
                client = _listener.AcceptTcpClient();
            }
            catch
            {
                break;
            }
            ThreadPool.QueueUserWorkItem(HandleClient, client);
        }
    }

    public void Stop()
    {
        _running = false;
        try { _listener.Stop(); } catch { }
    }

    private void HandleClient(object state)
    {
        using (var client = (TcpClient)state)
        {
            client.ReceiveTimeout = 8000;
            client.SendTimeout = 15000;
            try
            {
                using (var stream = client.GetStream())
                using (var reader = new StreamReader(stream, Encoding.ASCII, false, 4096, true))
                {
                    string requestLine = reader.ReadLine();
                    if (string.IsNullOrEmpty(requestLine)) return;

                    string line;
                    while (!string.IsNullOrEmpty(line = reader.ReadLine())) { }

                    string[] parts = requestLine.Split(' ');
                    if (parts.Length < 2) return;

                    string method = parts[0].ToUpperInvariant();
                    string rawPath = parts[1];
                    int qIdx = rawPath.IndexOf('?');
                    if (qIdx >= 0) rawPath = rawPath.Substring(0, qIdx);

                    if (method != "GET" && method != "HEAD")
                    {
                        WriteStatus(stream, "405 Method Not Allowed", "Method Not Allowed");
                        return;
                    }

                    string decoded = Uri.UnescapeDataString(rawPath).TrimStart('/');
                    if (string.IsNullOrEmpty(decoded)) decoded = "index.html";
                    decoded = decoded.Replace('/', Path.DirectorySeparatorChar);

                    string candidate = Path.GetFullPath(Path.Combine(_root, decoded));
                    if (!candidate.StartsWith(_root, StringComparison.OrdinalIgnoreCase))
                    {
                        WriteStatus(stream, "403 Forbidden", "Forbidden");
                        return;
                    }

                    if (Directory.Exists(candidate))
                    {
                        candidate = Path.Combine(candidate, "index.html");
                    }

                    if (!File.Exists(candidate))
                    {
                        WriteStatus(stream, "404 Not Found", "Not Found");
                        return;
                    }

                    string ext = Path.GetExtension(candidate);
                    string contentType;
                    if (!MimeTypes.TryGetValue(ext, out contentType))
                    {
                        contentType = "application/octet-stream";
                    }

                    byte[] body = File.ReadAllBytes(candidate);
                    var headerBuilder = new StringBuilder();
                    headerBuilder.Append("HTTP/1.1 200 OK\r\n");
                    headerBuilder.Append("Content-Type: ").Append(contentType).Append("\r\n");
                    headerBuilder.Append("Content-Length: ").Append(body.Length).Append("\r\n");
                    headerBuilder.Append("Cache-Control: no-cache\r\n");
                    headerBuilder.Append("X-Content-Type-Options: nosniff\r\n");
                    headerBuilder.Append("Connection: close\r\n\r\n");

                    byte[] headerBytes = Encoding.ASCII.GetBytes(headerBuilder.ToString());
                    stream.Write(headerBytes, 0, headerBytes.Length);
                    if (method == "GET")
                    {
                        stream.Write(body, 0, body.Length);
                    }
                    stream.Flush();
                }
            }
            catch
            {
                // 忽略客户端主动断开连接等瞬态异常
            }
        }
    }

    private static void WriteStatus(NetworkStream stream, string status, string text)
    {
        byte[] body = Encoding.UTF8.GetBytes(text);
        string headers =
            "HTTP/1.1 " + status + "\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Content-Length: " + body.Length + "\r\n" +
            "Connection: close\r\n\r\n";
        byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
        stream.Write(headerBytes, 0, headerBytes.Length);
        stream.Write(body, 0, body.Length);
        stream.Flush();
    }
}
"@

Add-Type -TypeDefinition $serverCode -Language CSharp

$server = $null
$boundPort = $PreferredPort

for ($p = $PreferredPort; $p -lt ($PreferredPort + 10); $p++) {
  try {
    $server = New-Object LocalOfflineHttpServer($ResolvedRoot, $p)
    $boundPort = $server.Port
    break
  } catch {
    continue
  }
}

if ($null -eq $server) {
  Write-Host "[错误] 端口 $PreferredPort~$($PreferredPort + 9) 均被占用，请关闭其他实例后重试。" -ForegroundColor Red
  exit 1
}

$url = "http://127.0.0.1:$boundPort/"
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  中文离线 PDF 检索工具 · 本地离线服务已启动" -ForegroundColor Green
Write-Host "  访问地址：$url" -ForegroundColor Yellow
Write-Host "  监听范围：仅限本机 127.0.0.1（零联网、无需管理员权限）" -ForegroundColor Gray
Write-Host "  提示：考试期间请勿关闭此窗口；关闭本窗口即可停止服务。" -ForegroundColor Gray
Write-Host "==========================================================" -ForegroundColor Cyan

if ($boundPort -ne $PreferredPort) {
  Write-Host "[提示] 默认端口 $PreferredPort 已被占用，已自动切换至 $boundPort（浏览器索引按端口隔离）。" -ForegroundColor Yellow
}

if (-not $NoBrowser) {
  Start-Process $url
}

try {
  $server.Run()
} finally {
  $server.Stop()
}
