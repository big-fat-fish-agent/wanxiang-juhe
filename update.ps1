param([switch]$Quiet)
# 万象聚合 一键更新（覆盖安装修复版）
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = 'big-fat-fish-agent/wanxiang-juhe'

if ($Quiet) { Start-Sleep -Milliseconds 1200 }
Write-Host "== 万象聚合 更新 ==" -ForegroundColor Cyan
Write-Host "目录: $here"

$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server\.mjs|waker\.mjs' }
if ($procs) {
  $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Host "已停止服务进程 $($procs.Count) 个"
  Start-Sleep -Milliseconds 1500
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$tmp = Join-Path $env:TEMP ('wx-update-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$zip = Join-Path $tmp 'update.zip'

# 通过 GitHub API 取「最新 release 的 zip 资源」，并加时间戳绕过 CDN 缓存
# （直接访问固定文件名会拿到 CDN 缓存的旧包，这就是“覆盖安装没更新”的原因）
$url = $null
try {
  $rel = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest?cb=$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())" -Headers @{ 'User-Agent' = 'wanxiang-juhe-updater' } -TimeoutSec 60
  $a = $rel.assets | Where-Object { $_.name -like '*.zip' } | Select-Object -First 1
  if ($a) { $url = $a.browser_download_url; Write-Host ("最新资源: {0} ({1:N0} 字节)" -f $a.name, $a.size) }
} catch { Write-Host "API 查询失败，改用固定地址" -ForegroundColor Yellow }
if (-not $url) { $url = "https://github.com/$repo/releases/latest/download/wanxiang-juhe-1.0.11.zip" }
$url = $url + '?cb=' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

Write-Host "下载: $url"
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 300
Write-Host ("下载完成: {0:N0} 字节" -f (Get-Item $zip).Length)

$exp = Join-Path $tmp 'pkg'
Expand-Archive -Path $zip -DestinationPath $exp -Force
$root = $exp
if (-not (Test-Path (Join-Path $root 'server.mjs'))) {
  $inner = Get-ChildItem $exp -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'server.mjs') } | Select-Object -First 1
  if ($inner) { $root = $inner.FullName }
}
if (-not (Test-Path (Join-Path $root 'server.mjs'))) { throw "压缩包里没找到 server.mjs" }

$newVer = [regex]::Match((Get-Content (Join-Path $root 'public\index.html') -Raw -Encoding UTF8), 'app\.js\?v=([0-9a-zA-Z]+)').Groups[1].Value
Write-Host "包里前端版本: $newVer"

# 旧代码目录整块删掉再拷，避免残留 / 嵌套目录
foreach ($d in @('public','lib','tools','assets')) {
  $dst = Join-Path $here $d
  if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
}
foreach ($f in @('server.mjs','waker.mjs','package.json','README.md','update.ps1','一键更新.bat')) {
  $src = Join-Path $root $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $here $f) -Force }
}
foreach ($d in @('public','lib','tools','assets')) {
  $src = Join-Path $root $d
  if (Test-Path $src) { Copy-Item $src (Join-Path $here $d) -Recurse -Force }
}
$droot = Join-Path $root 'data'
if (Test-Path $droot) {
  $dhere = Join-Path $here 'data'
  New-Item -ItemType Directory -Path $dhere -Force | Out-Null
  foreach ($f in @('config.default.json','tag-categories.json','tag-index.json.gz')) {
    $src = Join-Path $droot $f
    if (Test-Path $src) { Copy-Item $src (Join-Path $dhere $f) -Force }
  }
}

$nowVer = [regex]::Match((Get-Content (Join-Path $here 'public\index.html') -Raw -Encoding UTF8), 'app\.js\?v=([0-9a-zA-Z]+)').Groups[1].Value
Write-Host "本机前端版本: $nowVer"
if ($newVer -and $nowVer -ne $newVer) { Write-Host "警告：版本不一致，可能被占用" -ForegroundColor Red }

# 清掉嵌套残留（老包可能带进来）
foreach ($bad in @('public\public','lib\lib','tools\tools')) {
  $bp = Join-Path $here $bad
  if (Test-Path $bp) { Remove-Item $bp -Recurse -Force }
}
if (Test-Path (Join-Path $here 'waker.mjs')) {
  Start-Process -FilePath 'node' -ArgumentList 'waker.mjs' -WorkingDirectory $here -WindowStyle Hidden
} else {
  Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory $here -WindowStyle Hidden
}
Start-Sleep -Seconds 2
try {
  $v = Invoke-RestMethod 'http://127.0.0.1:8787/api/version' -TimeoutSec 15
  Write-Host ("服务端版本: {0}  目录: {1}" -f $v.build, $v.cwd) -ForegroundColor Green
} catch { Write-Host "服务还没起来，稍等刷新页面" -ForegroundColor Yellow }
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "更新完成，浏览器按 Ctrl+F5 刷新" -ForegroundColor Cyan
if (-not $Quiet -and -not $env:WX_NO_PAUSE) { Read-Host "按回车关闭" }