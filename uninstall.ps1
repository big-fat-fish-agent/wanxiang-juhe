<#
  万象聚合 —— 卸载脚本
  用法：卸载.bat 或 powershell -ExecutionPolicy Bypass -File uninstall.ps1 [-Target "..."] [-KeepData]

  做的事（就地安装默认保留程序文件，只清掉"安装痕迹"）：
    1. 结束从该目录启动的 Node 进程
    2. 删除桌面 / 开始菜单 / 开机启动的快捷方式
    3. 移除「应用和功能」注册项、注销守护计划任务
    4. 只有当注册表标记为「复制安装」时才删除该目录；便携/就地安装一律保留文件
#>
param(
  [string]$Target = '',
  [switch]$KeepData
)

$ErrorActionPreference = 'Continue'
$src = $PSScriptRoot
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WanXiangJuHe'
$reg = Get-ItemProperty $regPath -ErrorAction SilentlyContinue

if (-not $Target) {
  if ($reg.InstallLocation) { $Target = $reg.InstallLocation } else { $Target = $src }
}
$mode = if ($reg) { $reg.InstallMode } else { $null }

Write-Host ""
Write-Host "  万象聚合 · 卸载程序" -ForegroundColor Cyan
Write-Host "  目录：$Target"
Write-Host ""

# 1. 结束进程
Write-Host "[1/3] 结束相关进程"
$killed = 0
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {
  if ($_.CommandLine -and $_.CommandLine -like "*$Target*") {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    $killed++
  }
}
Write-Host "  已结束 $killed 个进程" -ForegroundColor Gray

# 2. 快捷方式 / 注册项 / 计划任务
Write-Host "[2/3] 清理快捷方式、注册项、开机自启"
foreach ($lnk in @(
    [IO.Path]::Combine([Environment]::GetFolderPath('Desktop'), '万象聚合.lnk'),
    [IO.Path]::Combine($env:APPDATA, 'Microsoft\Windows\Start Menu\Programs\万象聚合.lnk'),
    [IO.Path]::Combine([Environment]::GetFolderPath('Startup'), '万象聚合唤醒器.lnk')
  )) {
  if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host "  删除 $lnk" -ForegroundColor Gray }
}
if (Test-Path $regPath) {
  Remove-Item $regPath -Recurse -Force
  Write-Host "  移除卸载注册项" -ForegroundColor Gray
}
$task = Get-ScheduledTask -TaskName '万象聚合守护' -ErrorAction SilentlyContinue
if ($task) {
  Unregister-ScheduledTask -TaskName '万象聚合守护' -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "  注销计划任务「万象聚合守护」" -ForegroundColor Gray
}

# 3. 文件
Write-Host "[3/3] 处理程序文件"
$shouldDelete = ($mode -eq 'copy')
if ($shouldDelete -and (Test-Path $Target)) {
  if ($KeepData) {
    $keep = Join-Path $env:TEMP 'sizhan-data-backup'
    Remove-Item $keep -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path (Join-Path $Target 'data')) {
      Copy-Item (Join-Path $Target 'data') -Destination $keep -Recurse -Force
      Write-Host "  配置已备份到 $keep" -ForegroundColor Gray
    }
    Get-ChildItem $Target -Force | Where-Object { $_.Name -ne 'data' } | Remove-Item -Recurse -Force
  } else {
    Remove-Item $Target -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $Target) {
    Write-Host "  部分文件被占用，稍后可手动删除：$Target" -ForegroundColor Yellow
  } else {
    Write-Host "  已删除 $Target" -ForegroundColor Gray
  }
} else {
  Write-Host "  就地/便携安装：程序文件保留在 $Target" -ForegroundColor Gray
  Write-Host "  想彻底删掉，直接把这个文件夹删了就行（data\\ 里是你的配置）" -ForegroundColor Gray
}

Write-Host ""
Write-Host "  卸载完成。" -ForegroundColor Green
Write-Host ""
