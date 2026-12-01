<#
  万象聚合 —— 开机自启开关
  用法：powershell -ExecutionPolicy Bypass -File autostart.ps1 -Enable
        powershell -ExecutionPolicy Bypass -File autostart.ps1 -Disable
  说明：-Enable 会做两件事
        1) 在「启动」文件夹放一个指向 waker.vbs 的快捷方式
        2) 注册计划任务「万象聚合守护」，每 5 分钟检查端口，挂了自动拉起
#>
param([switch]$Enable, [switch]$Disable)

$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup '万象聚合唤醒器.lnk'
$vbs = Join-Path $dir 'waker.vbs'
$guard = Join-Path $dir 'guard.ps1'
$taskName = '万象聚合守护'
$node = if (Test-Path (Join-Path $dir 'runtime\node.exe')) { Join-Path $dir 'runtime\node.exe' } else { (Get-Command node).Source }

function Remove-GuardTask {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "  已移除守护任务" -ForegroundColor Green
  }
}

if ($Enable) {
  # 1) 启动快捷方式
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut($lnkPath)
  $lnk.TargetPath = 'wscript.exe'
  $lnk.Arguments = '"' + $vbs + '"'
  $lnk.WorkingDirectory = $dir
  $lnk.IconLocation = "$node,0"
  $lnk.Description = '万象聚合 · 唤醒器（访问 8787 时自动起服务）'
  $lnk.Save()
  Write-Host "  已加入开机启动：$lnkPath" -ForegroundColor Green

  # 2) 守护计划任务（登录时 + 每 5 分钟）
  if (Test-Path $guard) {
    # 用 wscript 跑一个隐藏的 vbs 去调 powershell：计划任务直接执行 powershell.exe 时，
    # 控制台窗口会先建出来再被 -WindowStyle Hidden 隐藏，用户能看到一闪而过的黑窗。
    $guardVbs = Join-Path $dir 'guard.vbs'
    if (Test-Path $guardVbs) {
      $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $guardVbs + '"')
    } else {
      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $guard + '"')
    }
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $extra = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigger, $extra) -Settings $settings -Force | Out-Null
    Write-Host "  守护任务已注册（每 5 分钟自检一次）" -ForegroundColor Green
  }

  # 3) 立刻跑起来（已经在跑也不会冲突）
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbs + '"') -WindowStyle Hidden
  Write-Host "  唤醒器已在后台运行：http://127.0.0.1:8787" -ForegroundColor Green
} elseif ($Disable) {
  if (Test-Path $lnkPath) {
    Remove-Item $lnkPath -Force
    Write-Host "  已移除开机启动" -ForegroundColor Green
  } else {
    Write-Host "  本来就没设置开机启动" -ForegroundColor Yellow
  }
  Remove-GuardTask
} else {
  Write-Host "用法：autostart.ps1 -Enable / -Disable" -ForegroundColor Yellow
}
