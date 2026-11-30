#Requires -Version 5.1
<#
.SYNOPSIS
  Skill Dock cross-platform installer for Windows (PowerShell 5.1+ / 7+).
.DESCRIPTION
  Installs the zero-dependency Skill Dock Antigravity plugin into:
    %USERPROFILE%\.gemini\config\plugins\skill-dock
  and initializes local master library folders under:
    %USERPROFILE%\.skill-dock\library
    %USERPROFILE%\.skill-dock\plugin-library
#>

$ErrorActionPreference = "Stop"

$PluginId = "skill-dock"
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DestDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\$PluginId"
$LibRoot = Join-Path $env:USERPROFILE ".skill-dock"

Write-Host "==> Installing Skill Dock for Antigravity (Windows)..." -ForegroundColor Cyan

# 1. Verify Node.js >= 18
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Error "Node.js (>= 18) was not found in PATH. Please install Node.js 18+ from https://nodejs.org/ and retry."
  exit 1
}

$NodeBin = $NodeCmd.Source
$NodeVer = (& $NodeBin -v).Trim()
$NodeMajor = [int](& $NodeBin -p "process.versions.node.split('.')[0]").Trim()
if ($NodeMajor -lt 18) {
  Write-Error "Node.js $NodeVer detected at $NodeBin, but Skill Dock requires Node.js >= 18."
  exit 1
}
Write-Host "    Node.js : $NodeVer ($NodeBin)"

# 2. Verify pre-built zero-dependency files exist
$Required = @(
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "dist\server.mjs",
  "dist\app.html",
  "scripts\session-check.mjs",
  "scripts\track-workspace.mjs"
)
foreach ($Rel in $Required) {
  $Full = Join-Path $SrcDir $Rel
  if (-not (Test-Path -LiteralPath $Full -PathType Leaf)) {
    Write-Error "Missing required file '$Rel' in $SrcDir. Run 'npm install && npm run build' first if installing from source."
    exit 1
  }
}

# 3. Copy runtime bundle into %USERPROFILE%\.gemini\config\plugins\skill-dock
New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
$RealSrc = (Resolve-Path -LiteralPath $SrcDir).Path.TrimEnd("\")
$RealDest = (Resolve-Path -LiteralPath $DestDir).Path.TrimEnd("\")

if ($RealSrc.Equals($RealDest, [System.StringComparison]::OrdinalIgnoreCase)) {
  Write-Host "    Source is already the target plugin directory; skipping copy."
} else {
  foreach ($DirName in @("dist", "scripts", "assets", "skills")) {
    $TargetSub = Join-Path $DestDir $DirName
    if (Test-Path -LiteralPath $TargetSub) {
      Remove-Item -LiteralPath $TargetSub -Recurse -Force
    }
    New-Item -ItemType Directory -Path $TargetSub -Force | Out-Null
  }

  foreach ($RootFile in @("plugin.json", "mcp_config.json", "hooks.json", "package.json", "README.md", "LICENSE")) {
    $SrcFile = Join-Path $SrcDir $RootFile
    if (Test-Path -LiteralPath $SrcFile -PathType Leaf) {
      Copy-Item -LiteralPath $SrcFile -Destination (Join-Path $DestDir $RootFile) -Force
    }
  }

  Copy-Item -LiteralPath (Join-Path $SrcDir "dist\server.mjs") -Destination (Join-Path $DestDir "dist\server.mjs") -Force
  Copy-Item -LiteralPath (Join-Path $SrcDir "dist\app.html") -Destination (Join-Path $DestDir "dist\app.html") -Force
  Copy-Item -LiteralPath (Join-Path $SrcDir "scripts\session-check.mjs") -Destination (Join-Path $DestDir "scripts\session-check.mjs") -Force
  Copy-Item -LiteralPath (Join-Path $SrcDir "scripts\track-workspace.mjs") -Destination (Join-Path $DestDir "scripts\track-workspace.mjs") -Force
  Copy-Item -Path (Join-Path $SrcDir "assets\*") -Destination (Join-Path $DestDir "assets") -Recurse -Force
  Copy-Item -Path (Join-Path $SrcDir "skills\*") -Destination (Join-Path $DestDir "skills") -Recurse -Force
}

# 4. Pin detected absolute Node path in the installed copy of mcp_config.json (keeps hooks portable via node)
$McpPath = Join-Path $DestDir "mcp_config.json"
$McpObj = Get-Content -LiteralPath $McpPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($McpObj.mcpServers."skill-dock-server") {
  $McpObj.mcpServers."skill-dock-server".command = $NodeBin
  $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($McpPath, ($McpObj | ConvertTo-Json -Depth 10) + "`n", $Utf8NoBom)
}

# 5. Prepare local master libraries without touching existing user skills
New-Item -ItemType Directory -Path (Join-Path $LibRoot "library") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $LibRoot "mcp-library") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $LibRoot "plugin-library") -Force | Out-Null

Write-Host ""
Write-Host "Skill Dock installed successfully!" -ForegroundColor Green
Write-Host "  Plugin path    : $DestDir"
Write-Host "  Skill library  : $(Join-Path $LibRoot 'library')"
Write-Host "  MCP library    : $(Join-Path $LibRoot 'mcp-library')"
Write-Host "  Plugin library : $(Join-Path $LibRoot 'plugin-library')"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Restart Antigravity (or refresh plugins / MCP servers)."
Write-Host "  2. Click '+' in the side panel -> select 'Skill Dock', or ask the agent to 'open Skill Dock'."
Write-Host "  3. Drop reusable Skill folders (containing SKILL.md) into $(Join-Path $LibRoot 'library') to browse them in Skill Dock."
