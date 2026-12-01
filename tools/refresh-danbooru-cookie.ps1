# 从 QQ 浏览器刷新 D站(Danbooru) Cookie —— 需要管理员权限（卷影复制）
# 用法：右键“以管理员身份运行”，或在管理员 PowerShell 里执行
#   powershell -ExecutionPolicy Bypass -File tools\refresh-danbooru-cookie.ps1
#
# 原理：
#   1. QQ 浏览器运行时会独占锁住 Cookies 数据库，普通读取会报“正由另一进程使用”；
#      这里用卷影复制(VSS)拿到一份只读快照。
#   2. Cookie 值是 AES-256-GCM 加密的，主密钥在 Local State 里，用当前用户 DPAPI 解开。
#   3. 解出来还要去掉 QQ 浏览器额外加的 32 字节前缀。
#   4. cf_clearance 与浏览器 UA 绑定，所以 UA 必须取 QQ 浏览器真实的，不能自己编。

param(
  [string]$QQBrowser = "G:\QQ浏览器\QQBrowser\QQBrowser.exe",
  [string]$Server = "http://127.0.0.1:8787",
  [int]$DebugPort = 9566
)

$ErrorActionPreference = 'Stop'
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
try { chcp 65001 | Out-Null } catch { }
$root = Split-Path $PSScriptRoot -Parent
$tmp = Join-Path $env:TEMP ("qqcookie_" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

function Find-Python {
  $cands = @()
  $c = Get-Command python -ErrorAction SilentlyContinue
  # WindowsApps 里的是应用商店占位符，不能用
  if ($c -and $c.Source -notlike '*WindowsApps*') { $cands += $c.Source }
  $dsh = "C:\Users\$env:USERNAME\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
  if (Test-Path $dsh) { $cands += $dsh }
  foreach ($p in $cands) {
    try {
      $v = & $p -c "import sys;print(sys.version_info[0])" 2>$null
      if ("$v".Trim() -eq '3') { return $p }
    } catch { }
  }
  throw "找不到可用的 python3，请安装或手动把 Python 路径传进来"
}

Write-Host "[1/5] 读取 QQ 浏览器真实 UA ..." -ForegroundColor Cyan
$prof = Join-Path $tmp "ua-profile"
Start-Process -FilePath $QQBrowser -ArgumentList "--user-data-dir=$prof", "--remote-debugging-port=$DebugPort", "--no-first-run", "--no-default-browser-check", "about:blank" -WindowStyle Minimized
$ua = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $tabs = Invoke-RestMethod "http://127.0.0.1:$DebugPort/json/list" -TimeoutSec 2
    $page = $tabs | Where-Object { $_.type -eq 'page' } | Select-Object -First 1
    if ($page) {
      $ws = New-Object System.Net.WebSockets.ClientWebSocket
      $ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
      $msg = '{"id":1,"method":"Runtime.evaluate","params":{"expression":"navigator.userAgent","returnByValue":true}}'
      $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
      $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
      $buf = New-Object byte[] 8192
      $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None).Result
      $json = [Text.Encoding]::UTF8.GetString($buf, 0, $res.Count) | ConvertFrom-Json
      $ua = $json.result.result.value
      $ws.Dispose()
      if ($ua) { break }
    }
  } catch { }
}
if (-not $ua) { throw "没能从 QQ 浏览器拿到 UA（可手动把 UA 写进 data\config.json 的 danbooru.userAgent）" }
Write-Host "      UA = $ua" -ForegroundColor DarkGray
Get-CimInstance Win32_Process -Filter "Name='QQBrowser.exe'" | Where-Object { $_.CommandLine -like "*$prof*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Host "[2/5] 创建卷影副本 ..." -ForegroundColor Cyan
$sc = ([WMIClass]'root\cimv2:Win32_ShadowCopy').Create('C:\', 'ClientAccessible')
if ($sc.ReturnValue -ne 0) { throw "创建卷影失败，ReturnValue=$($sc.ReturnValue)（需要管理员权限）" }
$shadow = Get-CimInstance Win32_ShadowCopy | Where-Object { $_.ID -eq $sc.ShadowID } | Select-Object -First 1
$dev = $shadow.DeviceObject

Write-Host "[3/5] 从快照复制 Cookies 数据库 ..." -ForegroundColor Cyan
$qqUserData = "$env:LOCALAPPDATA\Tencent\QQBrowser\User Data"
$rel = $qqUserData.Substring(3)  # 去掉 "C:\"
# PowerShell 不认 \\?\GLOBALROOT 前缀，必须走 .NET 文件 API
[System.IO.File]::WriteAllBytes("$tmp\Cookies", [System.IO.File]::ReadAllBytes("$dev\$rel\Default\Network\Cookies"))
[System.IO.File]::WriteAllBytes("$tmp\Local State", [System.IO.File]::ReadAllBytes("$dev\$rel\Local State"))
Write-Host "      $((Get-Item "$tmp\Cookies").Length) bytes" -ForegroundColor DarkGray

Write-Host "[4/5] 解密 ..." -ForegroundColor Cyan
$py = Find-Python
Write-Host "      python: $py" -ForegroundColor DarkGray
& $py (Join-Path $PSScriptRoot 'qq_cookie.py') --db "$tmp\Cookies" --local-state "$tmp\Local State" --out "$tmp\dump.json"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path "$tmp\dump.json")) { throw "cookie 解密前置步骤失败（python 导出）" }
node (Join-Path $PSScriptRoot 'qq_decrypt.mjs') "$tmp\dump.json" $ua $Server

Write-Host "[5/5] 清理 ..." -ForegroundColor Cyan
& vssadmin delete shadows /for=C: /oldest /quiet | Out-Null
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "完成。D站会立即用新 Cookie（无需重启）。" -ForegroundColor Green
