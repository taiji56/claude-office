# Claude Office のセットアップ（Windows）
# 1. Node.js があるか確かめる
# 2. この PC 専用の設定（local.json）を見本から作る（すでにあれば何もしない）
# 3. Claude Code のフックを ~/.claude/settings.json に足す（控えを作ってから）
# 4. デスクトップに「Claude Office」のショートカットを作る
# 使い方: このフォルダで  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host '1. Node.js を確かめます'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host '   Node.js がありません。https://nodejs.org から LTS 版を入れてから、もう一度実行してください。' -ForegroundColor Yellow
  exit 1
}
Write-Host "   OK（$(node --version)）"

Write-Host '2. この PC 専用の設定（local.json）'
$local = Join-Path $here 'local.json'
if (Test-Path $local) { Write-Host '   もうあります（そのまま使います）' }
else {
  Copy-Item (Join-Path $here 'local.example.json') $local
  Write-Host '   見本から作りました。仕事の場所（workplaces）と Obsidian の保管庫（punkRecords）を自分の PC に合わせて直してください。'
}

Write-Host '3. Claude Code のフック'
node (Join-Path $here 'tools\install-hooks.js')

Write-Host '4. デスクトップのショートカット'
$desk = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $desk 'Claude Office.lnk'))
$lnk.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$here\start.ps1`""
$lnk.WorkingDirectory = $here
$lnk.IconLocation = "$here\claude-office.ico,0"
$lnk.WindowStyle = 7
$lnk.Description = 'Claude Office を開く'
$lnk.Save()
Write-Host "   作りました（$desk\Claude Office.lnk）"

Write-Host ''
Write-Host 'できました。デスクトップの「Claude Office」をダブルクリックすると開きます。' -ForegroundColor Green
Write-Host '画面から秘書やディレクターと話すには、コマンド版の Claude Code へのログインが要ります（ターミナルで claude を起動して /login）。'
Write-Host '読み上げを使うなら VOICEVOX を起動しておいてください（なくても読み上げ以外は使えます）。'
