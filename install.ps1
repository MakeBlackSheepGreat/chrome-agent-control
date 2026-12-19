#requires -Version 5.1
<#
  Chrome浏览器通用的Agent操控插件 安装/修复脚本：
  - 确保本机 relay 常驻运行（WMI 创建独立进程，不随调用方退出）
  - 注册当前用户登录自启（HKCU Run）
  - 输出扩展加载路径与步骤（扩展只需手动加载一次）
#>
[CmdletBinding()]
param([switch]$NoAutostart)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$runtime = Join-Path $root '.runtime'
$scripts = Join-Path $root 'scripts'
New-Item -ItemType Directory -Force -Path $runtime, (Join-Path $runtime 'shots') | Out-Null
$node = (Get-Command node -ErrorAction Stop).Source
$relay = Join-Path $scripts 'relay.mjs'
$vbs = Join-Path $scripts 'relay-hidden.vbs'
$tokenFile = Join-Path $runtime 'token'
$extDir = Join-Path $root 'extension'
$tokenJs = Join-Path $extDir 'token.js'
if (-not (Test-Path $tokenFile)) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $newToken = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    [System.IO.File]::WriteAllText($tokenFile, $newToken, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output '已生成新的本地 relay 令牌。'
}
$token = ([System.IO.File]::ReadAllText($tokenFile)).Trim()
$nl = [Environment]::NewLine
$tokenContent = "self.EDGE_CONTROL_TOKEN = '" + $token + "';" + $nl
if (-not (Test-Path $tokenJs) -or ([System.IO.File]::ReadAllText($tokenJs) -ne $tokenContent)) {
    [System.IO.File]::WriteAllText($tokenJs, $tokenContent, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output '已写入 extension/token.js（本地令牌，已被 .gitignore 忽略）；请在浏览器扩展页重新加载本扩展。'
}
# 生成隐藏启动包装：使用当前机器的 node 与 relay 绝对路径，仓库本身不含任何个人路径
$vbsContent = 'Set sh = CreateObject("WScript.Shell")' + $nl + 'sh.Run """' + $node + '"" ""' + $relay + '""", 0, False' + $nl
[System.IO.File]::WriteAllText($vbs, $vbsContent, (New-Object System.Text.UTF8Encoding($false)))

function Get-Health { try { return Invoke-RestMethod "http://127.0.0.1:9333/health" -TimeoutSec 2 } catch { return $null } }
$h = Get-Health
if (-not $h) {
    $cmdLine = 'wscript.exe "' + $vbs + '"'
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine }
    if ($res.ReturnValue -ne 0) { throw "启动 relay 失败 ReturnValue=$($res.ReturnValue)" }
    for ($i = 0; $i -lt 20 -and -not $h; $i++) { Start-Sleep -Milliseconds 400; $h = Get-Health }
}
if (-not $h) { throw 'relay 启动后 8 秒内未就绪，请检查 .runtime\relay.log' }
Write-Output "relay 运行中：pid $($h.pid)    扩展在线：$($h.ext)"
if (-not $NoAutostart) {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    if (-not (Test-Path $runKey)) { New-Item -Path $runKey -Force | Out-Null }
    $val = 'wscript.exe "' + $vbs + '"'
    Set-ItemProperty -Path $runKey -Name 'EdgeControlRelay' -Value $val
    Write-Output '已注册登录自启：HKCU\Software\Microsoft\Windows\CurrentVersion\Run\EdgeControlRelay'
}
Write-Output ''
Write-Output '扩展目录：'
Write-Output (Join-Path $root 'extension')
Write-Output ''
Write-Output '首次安装（只需一次）：'
Write-Output '  1. 打开扩展管理页：Chrome 为 chrome://extensions，Edge 为 edge://extensions'
Write-Output '  2. 打开“开发人员模式”'
Write-Output '  3. Chrome 点“加载已解压的扩展程序”，Edge 点“加载解压缩的扩展”，选择上面的扩展目录'
Write-Output '  4. 运行：edge status  （确认扩展在线）'
