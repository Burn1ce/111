# DeepSeek proxy watchdog - resident loop
# Runs independently at user logon (via Startup folder).
# Every 8 seconds: if 127.0.0.1:8787 is not listening, (re)start deepseek-proxy.js.

$ErrorActionPreference = 'SilentlyContinue'

$workspace = 'C:\Users\13550\WorkBuddy\2026-12-07-11-42-29'
$proxy     = Join-Path $workspace 'deepseek-proxy.js'
$log       = Join-Path $workspace 'proxy-watchdog.log'

function Write-Log($msg) {
    try { Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) } catch {}
}

function Find-Node {
    $nodeRoot = 'C:\Users\13550\.workbuddy\binaries\node\versions'
    if (Test-Path $nodeRoot) {
        $versions = Get-ChildItem -Path $nodeRoot -Directory | Sort-Object Name -Descending
        foreach ($v in $versions) {
            $candidate = Join-Path $v.FullName 'node.exe'
            if (Test-Path $candidate) { return $candidate }
        }
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

Write-Log 'watchdog loop started'

while ($true) {
    $listener = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
    if (-not $listener) {
        $node = Find-Node
        if (-not $node) {
            Write-Log 'ERROR: node.exe not found'
        } elseif (-not (Test-Path $proxy)) {
            Write-Log 'ERROR: deepseek-proxy.js not found'
        } else {
            try {
                Start-Process -FilePath $node -ArgumentList ('"' + $proxy + '"') -WindowStyle Hidden
                Write-Log 'proxy (re)started'
            } catch {
                Write-Log ("ERROR: start failed: " + $_.Exception.Message)
            }
        }
    }
    Start-Sleep -Seconds 8
}
