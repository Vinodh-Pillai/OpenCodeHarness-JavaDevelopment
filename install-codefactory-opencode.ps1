param(
  [Parameter(Mandatory=$true)][string]$ProjectRoot,
  [string[]]$AdditionalProjectRoots = @()
)

$ErrorActionPreference = "Stop"
$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupRoot = Join-Path $HOME "opencode-codefactory-backups\$timestamp"
New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null

$sourceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$globalSource = Join-Path $sourceRoot "global\.config\opencode"
$globalTarget = Join-Path $HOME ".config\opencode"

function Backup-And-Copy($src, $dst, $name) {
  if (Test-Path $dst) {
    $safeName = $name -replace '[\\/:*?"<>| ]','_'
    $backupPath = Join-Path $backupRoot $safeName
    New-Item -ItemType Directory -Force -Path (Split-Path $backupPath -Parent) | Out-Null
    Copy-Item -Recurse -Force $dst $backupPath
  }
  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  Copy-Item -Recurse -Force (Join-Path $src "*") $dst
}

Write-Host "Backing up to $backupRoot"
Backup-And-Copy $globalSource $globalTarget "global-opencode"

$allProjects = @($ProjectRoot) + $AdditionalProjectRoots
foreach ($p in $allProjects) {
  $resolved = Resolve-Path $p
  Write-Host "Installing project config into $resolved"

  $projectSource = Join-Path $sourceRoot "project"
  foreach ($item in @("AGENTS.md","opencode.json","opencode.jsonc",".opencode",".agent-runtime")) {
    $srcItem = Join-Path $projectSource $item
    $dstItem = Join-Path $resolved $item
    if (Test-Path $dstItem) {
      $safe = (($resolved.Path + "-" + $item) -replace '[\\/:*?"<>| ]','_')
      Copy-Item -Recurse -Force $dstItem (Join-Path $backupRoot $safe)
    }
    Copy-Item -Recurse -Force $srcItem $dstItem
  }

  $platformSource = Join-Path $sourceRoot "codefactory-platform"
  $platformTarget = Join-Path $resolved "codefactory-platform"
  if (Test-Path $platformTarget) {
    $safe = (($resolved.Path + "-codefactory-platform") -replace '[\\/:*?"<>| ]','_')
    Copy-Item -Recurse -Force $platformTarget (Join-Path $backupRoot $safe)
  }
  Copy-Item -Recurse -Force $platformSource $platformTarget
}

Write-Host "Done. Backup created at $backupRoot"
Write-Host "Set CODEFACTORY_API_URL and CODEFACTORY_API_TOKEN before starting OpenCode."
