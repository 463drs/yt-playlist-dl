# Playlist Sync installer / updater for Windows. Safe to run again: each step skips what is already done.
#
#   From the web:     irm https://raw.githubusercontent.com/463drs/yt-playlist-dl/main/scripts/install.ps1 | iex
#                     installs to %LOCALAPPDATA%\yt-playlist-dl (code, data and music all live there)
#   From a download:  double-click scripts\install.bat  (installs into that folder, never downloads app code)
#
# What it does, nothing else:
#   1. installs uv (Python package manager, https://docs.astral.sh/uv/) if missing, with its official installer
#   2. web run only: downloads the app code (git clone/pull, or the GitHub zip if git is missing)
#   3. creates .venv (uv downloads Python if needed) and installs/updates requirements.txt into it
#   4. installs ffmpeg with winget if it is missing
# No admin rights are used; nothing is written outside the app folder except by the uv and winget installers;
# data\ and music\ are never touched.

$Repo = '463drs/yt-playlist-dl'

function Install-PlaylistSync {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'  # makes Invoke-WebRequest much faster on Windows PowerShell 5

    function Step($msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }
    function Check($what) { if ($LASTEXITCODE) { throw "$what failed (exit code $LASTEXITCODE)" } }

    # Run as scripts\install.ps1 inside the app folder -> install there. Run via "irm | iex" -> no script file,
    # install to LOCALAPPDATA.
    $root = if ($PSScriptRoot) { Split-Path $PSScriptRoot -Parent } else { '' }
    $local = $root -and (Test-Path (Join-Path $root 'app.py'))
    $App = if ($local) { $root } else { Join-Path $env:LOCALAPPDATA 'yt-playlist-dl' }
    Write-Host "Installing Playlist Sync into $App"

    Step 'uv'
    if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
        # uv's documented install command, in its own process so nothing it does can end this script
        powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://astral.sh/uv/install.ps1 | iex'; Check 'uv install'
        $env:Path = "$HOME\.local\bin;$env:Path"  # where uv installs itself; new windows get it from the user PATH
    } else { Write-Host 'already installed' }

    Step 'App code'
    if ($local) {
        Write-Host 'using this folder as it is'
    } elseif (Test-Path (Join-Path $App '.git')) {
        git -C $App pull --ff-only; Check 'git pull'
    } elseif (-not (Test-Path (Join-Path $App 'app.py')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
        git clone "https://github.com/$Repo.git" $App; Check 'git clone'
    } else {
        # no git: (re)download the zip and copy it over; data\ and music\ aren't in it, so they stay as they are
        $zip = Join-Path $env:TEMP 'yt-playlist-dl.zip'
        $tmp = Join-Path $env:TEMP 'yt-playlist-dl-zip'
        Invoke-WebRequest "https://github.com/$Repo/archive/refs/heads/main.zip" -OutFile $zip
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Expand-Archive $zip $tmp
        robocopy (Get-ChildItem $tmp)[0].FullName $App /E /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "copying the app files failed (robocopy exit code $LASTEXITCODE)" }
        Remove-Item $zip, $tmp -Recurse -Force
    }

    Step 'Python packages'
    $py = Join-Path $App '.venv\Scripts\python.exe'
    if (-not (Test-Path $py)) {
        uv venv --python 3.13 (Join-Path $App '.venv'); Check 'uv venv'
    }
    # -U: re-running this script is also how yt-dlp gets updated
    uv pip install --python $py -U -r (Join-Path $App 'requirements.txt'); Check 'uv pip install'

    Step 'ffmpeg'
    $wingetFfmpeg = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe"
    if ((Get-Command ffmpeg -ErrorAction SilentlyContinue) -or (Test-Path $wingetFfmpeg)) {
        Write-Host 'already installed'
    } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
        winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements; Check 'winget install'
    } else {
        Write-Warning 'winget not found: get ffmpeg from https://www.gyan.dev/ffmpeg/builds/ and set its folder in the app (gear menu)'
    }

    Write-Host "`nDone. To start it, double-click start_browser.vbs in $App" -ForegroundColor Green
    Write-Host '(or start.bat to see its console). To start it at login: Win+R -> shell:startup ->'
    Write-Host 'put a shortcut to start_hidden.vbs there.'
}

Install-PlaylistSync
