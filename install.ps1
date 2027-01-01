<#
  万象聚合 —— 安装脚本
  用法：安装.bat（推荐）或
        powershell -ExecutionPolicy Bypass -File install.ps1 [-Target "D:\某处"] [-NoShortcut] [-NoLaunch] [-NoAutostart]

  默认是「就地安装」：
    - 不复制任何文件，直接在你解压出来的这个目录里建快捷方式 / 开机自启 / 卸载项
    - 所以不会在 C 盘再冒出一份，改代码也只改一处
  想让程序搬到别的位置（老行为，会复制一份），才显式给 -Target "D:\某处"
#>
param(
  [string]$Target = '',
  [switch]$NoShortcut,
  [switch]$NoLaunch,
  [switch]$NoAutostart
)

$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$NODE_VERSION = 'v22.14.0'
$NODE_ZIP = "node-$NODE_VERSION-win-x64.zip"

if (-not $Target) { $Target = $src } else { $Target = [IO.Path]::GetFullPath($Target) }
$inPlace = ($Target.TrimEnd('\').ToLower() -eq $src.TrimEnd('\').ToLower())
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WanXiangJuHe'

function Write-Step($msg) { Write-Host "  $msg" -ForegroundColor Gray }
function Write-Ok($msg) { Write-Host "  ✓ $msg" -ForegroundColor Green }
function Write-Warn2($msg) { Write-Host "  ! $msg" -ForegroundColor Yellow }

Write-Host ""
Write-Host "  万象聚合 · 安装程序" -ForegroundColor Cyan
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Host "  目录：$Target"
Write-Host "  模式：$(if ($inPlace) { '就地安装（不复制文件）' } else { '复制到新目录' })"
Write-Host "  权限：$(if ($isAdmin) { '管理员' } else { '普通用户' })"
Write-Host ""
if (-not $isAdmin) {
  Write-Warn2 '当前不是管理员：开机自启要写系统计划任务，可能注册失败'
  Write-Warn2 '建议关掉后右键「安装.bat」→ 以管理员身份运行；其余功能不受影响'
}

# 旧安装提醒：注册表里指向别处、而且那个目录还在
$oldLoc = (Get-ItemProperty $regPath -Name InstallLocation -ErrorAction SilentlyContinue).InstallLocation
if ($oldLoc -and ($oldLoc.TrimEnd('\').ToLower() -ne $Target.TrimEnd('\').ToLower()) -and (Test-Path $oldLoc)) {
  Write-Warn2 "检测到另一份安装：$oldLoc"
  Write-Warn2 "建议先去那里运行「卸载.bat」，否则两份程序会抢 8787 端口"
}

# ---------------------------------------------------------------- 1. 文件
Write-Host "[1/4] 准备程序文件"
if ($inPlace) {
  if (-not (Test-Path (Join-Path $Target 'server.mjs'))) {
    throw "这个目录里没有 server.mjs，看起来不是程序目录：$Target"
  }
  Write-Ok "就地安装：不复制文件，直接用 $Target"
} else {
  New-Item -ItemType Directory -Force -Path $Target | Out-Null
  # 先删掉旧代码目录再拷，避免老文件残留/嵌套（data 不动）
  foreach ($d in @('lib', 'public', 'tools', 'assets')) {
    $dst = Join-Path $Target $d
    if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
  }
  foreach ($bad in @('public\public', 'lib\lib', 'tools\tools')) {
    $bp = Join-Path $Target $bad
    if (Test-Path $bp) { Remove-Item $bp -Recurse -Force }
  }
  foreach ($d in @('lib', 'public', 'tools', 'assets')) {
    if (Test-Path (Join-Path $src $d)) {
      Copy-Item (Join-Path $src $d) -Destination $Target -Recurse -Force
      Write-Step "$d\"
    }
  }
  $files = @('server.mjs', 'waker.mjs', 'package.json', 'README.md', '肥鱼指导手册.md', '说明.txt', 'autostart.ps1', 'guard.ps1', 'guard.vbs', 'menu.ps1', 'install.ps1', 'uninstall.ps1', 'waker.vbs', '管理.bat', '卸载.bat')
  foreach ($f in $files) {
    if (Test-Path (Join-Path $src $f)) { Copy-Item (Join-Path $src $f) -Destination $Target -Force }
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $Target 'data') | Out-Null
  foreach ($f in @('tag-categories.json', 'tag-index.json.gz')) {
    if (Test-Path (Join-Path $src "data\$f")) { Copy-Item (Join-Path $src "data\$f") -Destination (Join-Path $Target 'data') -Force }
  }
  Write-Ok "文件就位"
}

# 配置：只在没有 config.json 时用模板生成（保留用户已有的 Cookie / Key）
New-Item -ItemType Directory -Force -Path (Join-Path $Target 'data') | Out-Null
$cfgPath = Join-Path $Target 'data\config.json'
if (-not (Test-Path $cfgPath)) {
  if (Test-Path (Join-Path $src 'data\config.default.json')) {
    Copy-Item (Join-Path $src 'data\config.default.json') -Destination $cfgPath -Force
  }
  Write-Step "生成空配置（不含任何 Cookie / Key）"
} else {
  Write-Step "保留已有配置 data\config.json"
}

# ---------------------------------------------------------------- 2. Node 运行时
Write-Host "[2/4] 检查 Node.js 运行时"
$runtimeExe = Join-Path $Target 'runtime\node.exe'
$nodeExe = $null
if (Test-Path $runtimeExe) {
  $nodeExe = $runtimeExe
  Write-Ok "已有便携运行时"
} else {
  $sysNode = Get-Command node -ErrorAction SilentlyContinue
  if ($sysNode) {
    $ver = (& $sysNode.Source -v) -replace '^v', ''
    $major = [int]($ver -split '\.')[0]
    if ($major -ge 18) {
      $nodeExe = $sysNode.Source
      Write-Ok "使用系统 Node.js v$ver"
    }
  }
}
if (-not $nodeExe) {
  Write-Warn2 "未找到可用 Node.js（>=18），尝试下载便携版…"
  $tmpZip = Join-Path $env:TEMP "sizhan-node-$NODE_VERSION.zip"
  $urls = @(
    "https://npmmirror.com/mirrors/node/$NODE_VERSION/$NODE_ZIP",
    "https://nodejs.org/dist/$NODE_VERSION/$NODE_ZIP",
    "https://registry.npmmirror.com/-/binary/node/$NODE_VERSION/$NODE_ZIP"
  )
  $ok = $false
  foreach ($u in $urls) {
    try {
      Write-Step "下载 $u"
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -Uri $u -OutFile $tmpZip -UseBasicParsing -TimeoutSec 300
      if ((Get-Item $tmpZip).Length -gt 10MB) { $ok = $true; break }
    } catch {
      Write-Step "失败：$($_.Exception.Message)"
    }
  }
  if (-not $ok) {
    throw "下载 Node.js 失败。请手动安装 Node.js 18+（https://nodejs.org），或把 node.exe 放到 $Target\runtime\ 下再重试。"
  }
  Write-Step "解压到 runtime\"
  $expand = Join-Path $env:TEMP "sizhan-node-expand"
  Remove-Item $expand -Recurse -Force -ErrorAction SilentlyContinue
  Expand-Archive -Path $tmpZip -DestinationPath $expand -Force
  $inner = Get-ChildItem $expand -Directory | Select-Object -First 1
  New-Item -ItemType Directory -Force -Path (Join-Path $Target 'runtime') | Out-Null
  Copy-Item (Join-Path $inner.FullName '*') -Destination (Join-Path $Target 'runtime') -Recurse -Force
  Remove-Item $tmpZip, $expand -Recurse -Force -ErrorAction SilentlyContinue
  $nodeExe = $runtimeExe
  Write-Ok "便携运行时已就绪"
}
Set-Content -Path (Join-Path $Target 'data\node-path.txt') -Value $nodeExe -Encoding UTF8

# 快捷方式图标：优先用目录里的 app.ico，没有才退回 node.exe 的图标
$icoPath = Join-Path $Target 'app.ico'
if (Test-Path $icoPath) { $iconLoc = "$icoPath,0" } else { $iconLoc = "$nodeExe,0" }

# ---------------------------------------------------------------- 3. 启动脚本
Write-Host "[3/4] 启动脚本"
if ($inPlace) {
  Write-Ok "沿用目录里现有的 运行.bat / 管理.bat"
} else {
  $runBat = @'
@echo off
cd /d "%~dp0"
start "" wscript.exe "%~dp0waker.vbs"
ping -n 3 127.0.0.1 >nul
start "" http://127.0.0.1:8787
'@
  Set-Content -Path (Join-Path $Target '运行.bat') -Value $runBat -Encoding UTF8
  $adminBat = @'
@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0menu.ps1"
'@
  Set-Content -Path (Join-Path $Target '管理.bat') -Value $adminBat -Encoding UTF8
  Write-Ok "运行.bat / 管理.bat"
}

# ---------------------------------------------------------------- 4. 快捷方式 + 卸载项
Write-Host "[4/4] 注册快捷方式与卸载项"
if (-not $NoShortcut) {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($lnkPath in @(
      [IO.Path]::Combine([Environment]::GetFolderPath('Desktop'), '万象聚合.lnk'),
      [IO.Path]::Combine($env:APPDATA, 'Microsoft\Windows\Start Menu\Programs\万象聚合.lnk')
    )) {
    $lnk = $shell.CreateShortcut($lnkPath)
    $lnk.TargetPath = Join-Path $Target '运行.bat'
    $lnk.WorkingDirectory = $Target
    $lnk.IconLocation = $iconLoc
    $lnk.Description = '万象聚合 · P站 / G站 / D站 / AItag'
    $lnk.Save()
  }
  Write-Ok "桌面 + 开始菜单快捷方式"
}
New-Item -Path $regPath -Force | Out-Null
Set-ItemProperty -Path $regPath -Name DisplayName -Value '万象聚合'
Set-ItemProperty -Path $regPath -Name DisplayVersion -Value '1.0.10'
Set-ItemProperty -Path $regPath -Name Publisher -Value 'local'
Set-ItemProperty -Path $regPath -Name InstallLocation -Value $Target
Set-ItemProperty -Path $regPath -Name InstallMode -Value $(if ($inPlace) { 'portable' } else { 'copy' })
Set-ItemProperty -Path $regPath -Name DisplayIcon -Value $nodeExe
Set-ItemProperty -Path $regPath -Name NoModify -Value 1 -Type DWord
Set-ItemProperty -Path $regPath -Name NoRepair -Value 1 -Type DWord
Set-ItemProperty -Path $regPath -Name UninstallString -Value "powershell -ExecutionPolicy Bypass -File `"$Target\uninstall.ps1`""
Write-Ok "已加入「应用和功能」"

# 开机自启：登录后先跑唤醒器（约 50MB），访问 8787 才拉起真正服务
if (-not $NoAutostart) {
  $lnkPath = Join-Path ([Environment]::GetFolderPath('Startup')) '万象聚合唤醒器.lnk'
  $shell2 = New-Object -ComObject WScript.Shell
  $lnk2 = $shell2.CreateShortcut($lnkPath)
  $lnk2.TargetPath = 'wscript.exe'
  $lnk2.Arguments = """$(Join-Path $Target 'waker.vbs')"""
  $lnk2.WorkingDirectory = $Target
  $lnk2.IconLocation = $iconLoc
  $lnk2.Description = '万象聚合 · 唤醒器'
  $lnk2.Save()
  Write-Ok "已设置开机自启"
  Start-Process -FilePath 'wscript.exe' -ArgumentList """$(Join-Path $Target 'waker.vbs')""" -WindowStyle Hidden
  Write-Ok "唤醒器已在后台运行"
}

Write-Host ""
Write-Host "  安装完成：$Target" -ForegroundColor Green
if ($inPlace) {
  Write-Host "  就地安装：C 盘不会再生成第二份，以后改代码只改这个目录" -ForegroundColor Gray
} else {
  Write-Host "  已复制一份到新目录，原来的解压目录可以删掉了" -ForegroundColor Gray
}
Write-Host "  双击桌面的「万象聚合」即可启动（http://127.0.0.1:8787）" -ForegroundColor Gray
Write-Host ""

if (-not $NoLaunch) {
  Start-Process -FilePath (Join-Path $Target '运行.bat')
}
