# 万象聚合 · 守护脚本
# 由计划任务每 5 分钟跑一次：端口没监听就把唤醒器拉起来，并把启动命令写进日志。
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $dir 'data\guard.log'
$port = 8787

function Log($msg) {
  try {
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 262144)) { Remove-Item $log -Force }
    Add-Content -Path $log -Value $line -Encoding UTF8
  } catch { }
}

$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) { exit 0 }

Log '端口未监听，尝试拉起唤醒器'
$vbs = Join-Path $dir 'waker.vbs'
if (Test-Path $vbs) {
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbs`"" -WindowStyle Hidden
  Start-Sleep -Seconds 3
  $again = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  if ($again) { Log '已恢复' } else { Log '拉起失败（仍然没监听）' }
} else {
  Log "找不到 $vbs"
}
