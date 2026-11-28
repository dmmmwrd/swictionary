# Start-Swictionary.ps1
# One-click launcher for Swictionary (Online Multiplayer + Solo vs. Claude).
# Uses Node.js if installed, otherwise Python 3 (zero installs), and opens a free
# Cloudflare internet link automatically if cloudflared is present.
# Usage: right-click > "Run with PowerShell", or:
#   powershell -ExecutionPolicy Bypass -File .\Start-Swictionary.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$port = 8777
$url  = "http://localhost:$port/"

Write-Host ""
Write-Host "  ===== SWICTIONARY =====" -ForegroundColor Cyan
Write-Host ""

$node = Get-Command node -ErrorAction SilentlyContinue
$py   = Get-Command py -ErrorAction SilentlyContinue
if (-not $py) { $py = Get-Command python -ErrorAction SilentlyContinue }

if ($node -and (Test-Path (Join-Path $root "server.js"))) {
  if (-not (Test-Path (Join-Path $root "node_modules\ws"))) {
    Write-Host "  First run: installing WebSocket dependency (ws)..." -ForegroundColor Cyan
    npm install --no-audit --no-fund | Out-Null
  }
  Write-Host "  Leave this window open while you play. Press Ctrl+C here to stop." -ForegroundColor DarkGray
  Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 2; Start-Process $u } -ArgumentList $url | Out-Null
  $env:PORT = "$port"
  node server.js
  return
}

if ($py -and (Test-Path (Join-Path $root "server.py"))) {
  Write-Host "  Leave this window open while you play. Press Ctrl+C here to stop." -ForegroundColor DarkGray
  Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 2; Start-Process $u } -ArgumentList $url | Out-Null
  $env:PORT = "$port"
  & $py.Source server.py
  return
}

# Fallback: built-in PowerShell static server (solo mode only)
Write-Host "  Note: Node.js and Python were not found — starting solo-only static server." -ForegroundColor Yellow
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$port/")
try { $listener.Start() }
catch {
  Write-Host "Could not start server on port $port. Is it already running? Try opening $url" -ForegroundColor Yellow
  Start-Process $url
  return
}

Write-Host "  Swictionary is being served at: $url" -ForegroundColor White
Write-Host "  Leave this window open while you play. Press Ctrl+C here to stop." -ForegroundColor DarkGray
Start-Process $url

$mime = @{
  ".html"="text/html"; ".js"="text/javascript"; ".css"="text/css";
  ".png"="image/png"; ".jpg"="image/jpeg"; ".svg"="image/svg+xml"; ".ico"="image/x-icon";
  ".webmanifest"="application/manifest+json"
}

try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.TrimStart("/"))
    if ([string]::IsNullOrWhiteSpace($rel)) { $rel = "swictionary.html" }
    $path = Join-Path $root $rel
    if (-not (Test-Path $path -PathType Leaf)) { $path = Join-Path (Join-Path $root "public") $rel }
    if (Test-Path $path -PathType Leaf) {
      $bytes = [System.IO.File]::ReadAllBytes($path)
      $ext = [System.IO.Path]::GetExtension($path).ToLower()
      if ($mime.ContainsKey($ext)) { $ctx.Response.ContentType = $mime[$ext] }
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
      $ctx.Response.StatusCode = 404
      $msg = [System.Text.Encoding]::UTF8.GetBytes("Not found: $rel")
      $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
    }
    $ctx.Response.Close()
  }
} finally {
  $listener.Stop(); $listener.Close()
  Write-Host "Server stopped." -ForegroundColor DarkGray
}
