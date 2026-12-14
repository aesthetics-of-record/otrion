# The real installer writes per-user registry keys. Run only on a disposable hosted runner.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'This test requires a disposable GitHub-hosted runner.'
}

$product = Get-Content product.json -Raw | ConvertFrom-Json
$setup = Resolve-Path ".build/win32-x64/user-setup/VSCodeSetup.exe"
$root = Join-Path $env:RUNNER_TEMP "Otrion update $([guid]::NewGuid())"
$app = Join-Path $root 'app'
New-Item -ItemType Directory -Path "$app\_" | Out-Null
Set-Content "$app\Otrion.exe" 'old executable'
Set-Content "$app\_\Otrion.exe" 'failed update'
Set-Content "$app\_\stale.txt" 'stale'
Set-Content "$app\keep.txt" 'unrelated'
Set-Content "$root\lock" 'flag'
Set-Content "$root\args" "`"$root\probe.cjs`""
Set-Content "$root\probe.cjs" @'
const path = require('node:path');
const product = require(path.join(path.dirname(process.execPath), 'resources/app/product.json'));
require('node:fs').writeFileSync(path.join(__dirname, 'started'), product.otrionVersion);
'@

# Simulate the running app, then release its lock and mutex as Restart to Update does.
$env:ELECTRON_RUN_AS_NODE = '1'
$mutex = [Threading.Mutex]::new($false, $product.win32MutexName)
try {
    $installer = Start-Process -FilePath $setup -WindowStyle Hidden -PassThru -ArgumentList @(
        '/verysilent', '/suppressmsgboxes', '/nocloseapplications', '/mergetasks=runcode,!desktopicon,!quicklaunchicon',
        "/dir=`"$app`"", "/log=`"$root\setup.log`"", "/update=`"$root\lock`"", "/relaunchargs=`"$root\args`""
    )
    $deadline = [DateTime]::UtcNow.AddMinutes(4)
    while (!(Test-Path "$app\updating_version")) {
        if ($installer.HasExited -or [DateTime]::UtcNow -gt $deadline) {
            throw 'Installer did not stage the update'
        }
        Start-Sleep -Milliseconds 250
    }
    if (!(Test-Path "$app\_\Otrion.exe") -or (Test-Path "$app\_\stale.txt")) {
        throw 'Unexpected staged files'
    }
    Remove-Item -LiteralPath "$root\lock"
} finally {
    $mutex.Dispose()
}

if (!$installer.WaitForExit(180000) -or $installer.ExitCode -ne 0) {
    Get-Content "$root\setup.log" -Tail 30
    throw 'Background update failed'
}
for ($i = 0; $i -lt 100 -and !(Test-Path "$root\started"); $i++) {
    Start-Sleep -Milliseconds 100
}
if ((Get-Content "$root\started" -Raw) -ne $product.otrionVersion -or
    (Test-Path "$app\_") -or (Test-Path "$app\updating_version") -or !(Test-Path "$app\keep.txt")) {
    throw 'Update did not relaunch the packaged version cleanly'
}
