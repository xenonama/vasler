# Vasler tray helper
# Started hidden by the Vasler server (node ... --hidden) when Vasler.bat runs
# in hidden mode. Adds a notification-area icon with:
#   - Open Vasler        (opens the UI in the default browser)
#   - Stop Vasler & Exit (shuts the local server down and removes the icon)
# Double-clicking the tray icon also opens the UI.
# No external modules are needed: only the built-in Windows Forms / Drawing.
param(
    [int]$ServerPid = 0,
    [int]$Port = 47821
)

$ErrorActionPreference = 'SilentlyContinue'
$script:here = $PSScriptRoot                     # ...\scripts\windows
$script:root = Split-Path -Parent (Split-Path -Parent $script:here)
$script:url = "http://127.0.0.1:$Port/"
$script:serverPid = $ServerPid
$script:iconBitmap = $null
$script:notify = $null
$script:timer = $null
$script:closing = $false

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

function Get-VaslerProcess {
    if ($script:serverPid -le 0) { return $null }
    return Get-Process -Id $script:serverPid -ErrorAction SilentlyContinue
}

function Show-VaslerUi {
    try { Start-Process $script:url } catch {}
}

function Stop-VaslerServer {
    try {
        Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($script:url + 'api/shutdown-server') -ContentType 'application/json' -Body '{"args":[]}' -TimeoutSec 3 | Out-Null
    } catch {}
    $p = Get-VaslerProcess
    if ($p) {
        try {
            if (-not $p.WaitForExit(3000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
}

function Close-VaslerTray {
    if ($script:closing) { return }
    $script:closing = $true
    try { if ($script:timer) { $script:timer.Stop(); $script:timer.Dispose() } } catch {}
    try { if ($script:notify) { $script:notify.Visible = $false; $script:notify.Dispose() } } catch {}
    try { [System.Windows.Forms.Application]::Exit() } catch {}
}

function New-VaslerTrayIcon {
    $png = Join-Path $script:root 'assets\icon.png'
    if (Test-Path $png) {
        try {
            $script:iconBitmap = New-Object System.Drawing.Bitmap($png)
            return [System.Drawing.Icon]::FromHandle($script:iconBitmap.GetHicon())
        } catch {}
    }
    return [System.Drawing.SystemIcons]::Application
}

# Nothing to control if the server process is already gone.
if (-not (Get-VaslerProcess)) { exit 0 }

$script:notify = New-Object System.Windows.Forms.NotifyIcon
$script:notify.Icon = New-VaslerTrayIcon
$script:notify.Text = 'Vasler - running in background'
$script:notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('Open Vasler')
$openItem.Font = New-Object System.Drawing.Font -ArgumentList $openItem.Font, ([System.Drawing.FontStyle]::Bold)
$openItem.Add_Click({ Show-VaslerUi })
$menu.Items.Add('-') | Out-Null
$stopItem = $menu.Items.Add('Stop Vasler && Exit')
$stopItem.Add_Click({
    Stop-VaslerServer
    Close-VaslerTray
})
$script:notify.ContextMenuStrip = $menu
$script:notify.Add_DoubleClick({ Show-VaslerUi })
$script:notify.Add_BalloonTipClicked({ Show-VaslerUi })

# If the server stops for any reason (Settings > Stop server, crash, ...), remove the icon.
$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 1500
$script:timer.Add_Tick({
    if (-not (Get-VaslerProcess)) { Close-VaslerTray }
})
$script:timer.Start()

if ($env:VASLER_NO_OPEN -ne '1') {
    try {
        $script:notify.ShowBalloonTip(4000, 'Vasler is running in the background',
            'Right-click the tray icon to open the UI or stop the server.',
            [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {}
}

[System.Windows.Forms.Application]::Run()

try { if ($script:timer) { $script:timer.Stop(); $script:timer.Dispose() } } catch {}
try { if ($script:notify) { $script:notify.Visible = $false; $script:notify.Dispose() } } catch {}
exit 0
