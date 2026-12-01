# 万象聚合 · 管理菜单
# 用法：双击 管理.bat（交互菜单）
#       powershell -File menu.ps1 -Action install|uninstall|autostart-on|autostart-off|waker|server|cookie
param(
  [string]$Action = '',   # 直接执行某个动作（不给就走菜单）
  [string]$Target = ''    # 传给 install.ps1 的目标目录
)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Join-Path $dir 'runtime\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }

# 重启：只换掉服务进程（server.mjs），唤醒器不动；下一次请求由 waker 重新拉起
function Restart-Service {
  Say ''
  Say '重启服务（唤醒器保留，服务进程重新拉起）' 'Cyan'

  # 1) 结束当前服务进程：认 8788 端口的占用者，避免误杀别的 node 程序
  $childPort = if ($env:WAKER_CHILD_PORT) { [int]$env:WAKER_CHILD_PORT } else { 8788 }
  $kids = @()
  $owner = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalPort -eq $childPort } | Select-Object -First 1
  if ($owner) {
    $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $owner.OwningProcess) -ErrorAction SilentlyContinue
    if ($p -and $p.CommandLine -and $p.CommandLine -match 'server\.mjs') { $kids = @($p) }
    else { Say ('  8788 被别的程序占着（PID ' + $owner.OwningProcess + '），跳过') 'Yellow' }
  } else {
    # 端口没占，再按 waker 的子进程找一遍
    $wakerPids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -match 'waker\.mjs' } | ForEach-Object { $_.ProcessId })
    if ($wakerPids.Count -gt 0) {
      $kids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
          $_.CommandLine -and $_.CommandLine -match 'server\.mjs' -and
          $wakerPids -contains $_.ParentProcessId
        })
    }
  }

  if ($kids.Count -eq 0) {
    Say '  没发现正在跑的服务进程（可能已经空闲退出）' 'DarkGray'
  } else {
    foreach ($k in $kids) {
      try {
        Stop-Process -Id $k.ProcessId -Force -ErrorAction Stop
        Say ('  已结束服务进程 PID ' + $k.ProcessId) 'DarkGray'
      } catch {
        Say ('  结束 PID ' + $k.ProcessId + ' 失败：' + $_.Exception.Message) 'Yellow'
      }
    }
    # 等内部端口释放
    $freed = $false
    for ($i = 0; $i -lt 20; $i++) {
      $busy = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPort -eq $childPort }
      if (-not $busy) { $freed = $true; break }
      Start-Sleep -Milliseconds 250
    }
    if (-not $freed) { Say '  内部端口还占着，先继续试' 'Yellow' }
  }

  # 2) 唤醒器在跑就不用管；没跑就先开它（否则没人拉起服务进程）
  $wakerUp = $false
  try {
    $null = Invoke-WebRequest 'http://127.0.0.1:8787/__waker/state' -UseBasicParsing -TimeoutSec 3
    $wakerUp = $true
  } catch {
    $wakerUp = $false
  }
  if (-not $wakerUp) {
    Say '  唤醒器没在跑，先开起来…' 'Yellow'
    Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $dir 'waker.vbs') + '"') -WindowStyle Hidden
    Start-Sleep -Seconds 2
  }

  # 3) 预热：请求一次，让 waker 重新 spawn 服务进程并等到就绪
  Say '  等新服务进程起来…' 'DarkGray'
  $ok = $false
  for ($i = 0; $i -lt 6; $i++) {
    try {
      $null = Invoke-WebRequest 'http://127.0.0.1:8787/api/status' -UseBasicParsing -TimeoutSec 30
      $ok = $true
      break
    } catch {
      Start-Sleep -Milliseconds 800
    }
  }

  if ($ok) {
    $v = $null
    try { $v = Invoke-RestMethod 'http://127.0.0.1:8787/api/version' -TimeoutSec 5 } catch { }
    if ($v) { Say ('  重启完成：build ' + $v.build + ' · ' + $v.cwd) 'Green' }
    else { Say '  重启完成' 'Green' }
  } else {
    Say '  没等到服务就绪，去看 data\waker.log' 'Red'
  }
}

function Do-Action([string]$name) {
  switch ($name) {
    'install' {
      $args2 = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $dir 'install.ps1'))
      if ($Target) { $args2 += @('-Target', $Target) }
      & powershell @args2
    }
    'uninstall' {
      $args2 = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $dir 'uninstall.ps1'))
      if ($Target) { $args2 += @('-Target', $Target) }
      & powershell @args2
    }
    'autostart-on' {
      & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir 'autostart.ps1') -Enable
    }
    'autostart-off' {
      & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir 'autostart.ps1') -Disable
    }
    'waker' {
      Say '前台运行唤醒器（关掉这个窗口就停）' 'Cyan'
      Push-Location $dir
      try { & $node 'waker.mjs' } finally { Pop-Location }
    }
    'server' {
      Say '直接运行服务进程（开发调试用）' 'Cyan'
      Push-Location $dir
      try { & $node 'server.mjs' } finally { Pop-Location }
    }
    'restart' { Restart-Service }
    'cookie' {
      Say '刷新 D站 Cookie（会弹管理员权限）' 'Cyan'
      Start-Process powershell -Verb RunAs -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $dir 'tools\refresh-danbooru-cookie.ps1')
      ) -Wait
    }
    default { Say "未知动作：$name" 'Red' }
  }
}

if ($Action) {
  Do-Action $Action
  exit 0
}

while ($true) {
  Write-Host ''
  Say '=========================================' 'Cyan'
  Say '  万象聚合 · 管理菜单' 'Cyan'
  Say '=========================================' 'Cyan'
  Say '  1  启动（打开 http://127.0.0.1:8787）' 'White'
  Say '  2  开机自启：打开（需管理员权限）' 'White'
  Say '  3  开机自启：关闭（需管理员权限）' 'White'
  Say '  4  前台运行唤醒器（看日志）' 'White'
  Say '  5  只跑服务进程（开发调试）' 'White'
  Say '  6  刷新 D站 Cookie（管理员）' 'White'
  Say '  7  重启服务（不用关浏览器，唤醒器保留）' 'White'
  Say '  0  退出' 'White'
  Say '' 'Gray'
  Say '  安装 / 卸载请用同目录的 安装.bat / 卸载.bat' 'DarkGray'
  Say '  开机自启会写系统计划任务：请右键「以管理员身份运行」管理.bat，否则会失败' 'DarkGray'
  Write-Host ''
  $pick = Read-Host '请输入编号'

  switch ($pick) {
    '1' {
      Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $dir 'waker.vbs') + '"') -WindowStyle Hidden
      Start-Sleep -Seconds 2
      Start-Process 'http://127.0.0.1:8787'
      Say '已启动，浏览器应该已经打开了。' 'Green'
    }
    '2' { Do-Action 'autostart-on' }
    '3' { Do-Action 'autostart-off' }
    '4' { Do-Action 'waker' }
    '5' { Do-Action 'server' }
    '6' { Do-Action 'cookie' }
    '7' { Restart-Service }
    '0' { exit 0 }
    default { Say '没这个编号，重来。' 'Yellow' }
  }
}
