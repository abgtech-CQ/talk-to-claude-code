# Start or stop the talk-to-claude-code voice connector on Windows.
#
#   .\voice-connector.ps1 start    # server on 127.0.0.1:8787, published by Tailscale Funnel on :443
#   .\voice-connector.ps1 stop     # stop the server and remove the Funnel mapping
#   .\voice-connector.ps1 status   # is it running, and what is Funnel serving
#   .\voice-connector.ps1 url      # print the connector URL (contains the secret: treat it as a password)
#
# Writes are limited to the sessions in $Allow. Never set CLAUDE_REMOTE_MCP_NO_AUTH.
#   .\voice-connector.ps1 ensure   # start only if it is not already running (used by the logon task every 5 minutes)
param([ValidateSet('start', 'stop', 'status', 'url', 'ensure')][string]$Action = 'status')

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$Run = Join-Path $Root '.run'
$PidFile = Join-Path $Run 'server.pid'
$TokenFile = Join-Path $Run 'token'
$Log = Join-Path $Run 'server.log'
$Port = 8787
$FunnelPort = 443
$Allow = 'voice-clinton,voice-nicole,prp-manager,home-hub,akaysha-01,akaysha-8d'
$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe'

function Get-ServerProcess {
    if (-not (Test-Path $PidFile)) { return $null }
    $id = [int](Get-Content $PidFile -Raw)
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $p -or $p.ProcessName -ne 'node') { return $null }
    # After a reboot the saved pid can belong to an unrelated node process: only claim ours.
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue).CommandLine
    if ($cmd -and $cmd.Contains((Join-Path $Root 'dist\index.js')) -and $cmd.Contains('--http')) { return $p }
    return $null
}

function Get-PublicHost {
    $json = & $Tailscale status --json | ConvertFrom-Json
    return $json.Self.DNSName.TrimEnd('.')
}

function Test-Health {
    try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "http://127.0.0.1:$Port/healthz").StatusCode -eq 200 } catch { return $false }
}

if ($Action -eq 'ensure') {
    if ((Get-ServerProcess) -and (Test-Health)) { return }
    $Action = 'start'
}

switch ($Action) {
    'start' {
        if (-not (Test-Path (Join-Path $Root 'dist\index.js'))) { throw "dist\index.js missing: run 'npm run build' first" }
        New-Item -ItemType Directory -Force $Run | Out-Null
        if (-not (Test-Path $TokenFile)) {
            $bytes = New-Object byte[] 24
            [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
            [IO.File]::WriteAllText($TokenFile, (($bytes | ForEach-Object { $_.ToString('x2') }) -join ''))
            icacls $TokenFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
        }

        $existing = Get-ServerProcess
        if ($existing) { Stop-Process -Id $existing.Id -Force; Start-Sleep 1 }

        # Start clean: a server launched from inside a Claude Code session must not inherit its identity.
        Get-ChildItem env: | Where-Object { $_.Name -like 'CLAUDE_CODE_*' -or $_.Name -in 'CLAUDECODE', 'CLAUDE_PID' } |
            ForEach-Object { Remove-Item "env:$($_.Name)" }
        $env:CLAUDE_REMOTE_MCP_TOKEN = (Get-Content $TokenFile -Raw).Trim()
        $env:CLAUDE_REMOTE_MCP_ALLOW = $Allow
        Remove-Item env:CLAUDE_REMOTE_MCP_NO_AUTH -ErrorAction SilentlyContinue

        $p = Start-Process -FilePath node -ArgumentList "`"$Root\dist\index.js`" --http --port $Port" `
            -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $Log -RedirectStandardError "$Log.err"
        Remove-Item env:CLAUDE_REMOTE_MCP_TOKEN
        Set-Content -Path $PidFile -Value $p.Id

        $ok = $false
        for ($i = 0; $i -lt 40 -and -not $ok; $i++) { Start-Sleep -Milliseconds 250; $ok = Test-Health }
        if (-not $ok) { Get-Content "$Log.err" -ErrorAction SilentlyContinue; throw 'server failed to start (see .run\server.log.err)' }

        # Without the funnel capability, 'tailscale funnel' blocks waiting for the admin to enable it.
        $caps = (& $Tailscale status --json | ConvertFrom-Json).Self.CapMap.PSObject.Properties.Name
        if ($caps -notcontains 'funnel' -and $caps -notcontains 'https://tailscale.com/cap/funnel') {
            throw 'Funnel is not enabled for this device yet. Enable HTTPS certificates and Funnel in the Tailscale admin console, then run start again. The local server is up on 127.0.0.1.'
        }
        & $Tailscale funnel --bg --https=$FunnelPort $Port | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Tailscale Funnel failed (exit $LASTEXITCODE). Is Funnel enabled for this device?" }
        Write-Host "Running. Writes allowed only to: $Allow"
        Write-Host "Public endpoint: https://$(Get-PublicHost):$FunnelPort/mcp/<token>"
        Write-Host "Show the full connector URL with: .\voice-connector.ps1 url"
    }
    'stop' {
        $p = Get-ServerProcess
        if ($p) { Stop-Process -Id $p.Id -Force }
        Remove-Item $PidFile -ErrorAction SilentlyContinue
        # 'funnel ... off' also blocks on an enable prompt when there is no serve config, so only run it when one exists.
        $serve = (& $Tailscale funnel status 2>&1) -join "`n"
        if ($serve -notmatch 'No serve config') { & $Tailscale funnel --https=$FunnelPort off 2>$null | Out-Null }
        Write-Host 'Stopped: server down, Funnel mapping removed.'
    }
    'status' {
        $p = Get-ServerProcess
        Write-Host "Server: $(if ($p -and (Test-Health)) { "running (pid $($p.Id))" } else { 'stopped' })"
        Write-Host "Writes allowed only to: $Allow"
        & $Tailscale funnel status
    }
    'url' {
        if (-not (Test-Path $TokenFile)) { throw 'No token yet: run start first.' }
        Write-Host "https://$(Get-PublicHost):$FunnelPort/mcp/$((Get-Content $TokenFile -Raw).Trim())"
    }
}
