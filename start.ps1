# Claude Office を起動する（サーバーを裏で動かし、Edge のアプリ画面で開く）
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 4519
$url = "http://localhost:$port"

$running = $false
# 軽いページで確かめる（/api/state は最初の 1 回に時間がかかるので使わない）
try { Invoke-WebRequest "$url/api/looks" -UseBasicParsing -TimeoutSec 5 | Out-Null; $running = $true } catch {}
if (-not $running) {
  Start-Process -FilePath "node" -ArgumentList "`"$here\server.js`"" -WorkingDirectory $here -WindowStyle Hidden
  Start-Sleep -Milliseconds 800
}
# --app でアドレスバーのない、デスクトップアプリのような窓になる
Start-Process "msedge" -ArgumentList "--app=$url", "--window-size=1500,950"
