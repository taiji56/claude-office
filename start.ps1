# Claude Office を起動する（サーバーを裏で動かし、Edge のアプリ画面で開く）
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 4519
$url = "http://localhost:$port"

$running = $false
try { Invoke-WebRequest "$url/api/state" -UseBasicParsing -TimeoutSec 2 | Out-Null; $running = $true } catch {}
if (-not $running) {
  Start-Process -FilePath "node" -ArgumentList "`"$here\server.js`"" -WorkingDirectory $here -WindowStyle Hidden
  Start-Sleep -Milliseconds 800
}
# --app でアドレスバーのない、デスクトップアプリのような窓になる
Start-Process "msedge" -ArgumentList "--app=$url", "--window-size=1500,950"
