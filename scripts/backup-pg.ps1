$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
  throw 'DATABASE_URL must be set in the environment.'
}

if ([string]::IsNullOrWhiteSpace($env:BACKUP_DIR)) {
  $backupDir = Join-Path $HOME '.local\share\ems\postgres-backups'
} else {
  $backupDir = $env:BACKUP_DIR
}

$keepCount = 14
if (-not [string]::IsNullOrWhiteSpace($env:BACKUP_KEEP_COUNT)) {
  if ($env:BACKUP_KEEP_COUNT -notmatch '^[1-9][0-9]*$') {
    throw 'BACKUP_KEEP_COUNT must be a positive integer.'
  }
  $keepCount = [int]$env:BACKUP_KEEP_COUNT
}

$pgDump = Get-Command 'pg_dump' -ErrorAction SilentlyContinue
if (-not $pgDump) {
  throw 'pg_dump was not found on PATH.'
}

$backupDir = [System.IO.Path]::GetFullPath($backupDir)
[System.IO.Directory]::CreateDirectory($backupDir) | Out-Null
$stamp = [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'", [Globalization.CultureInfo]::InvariantCulture)
$dumpFile = Join-Path $backupDir "ems-postgres-$stamp.dump"
if (Test-Path -LiteralPath $dumpFile) {
  throw 'A backup with this timestamp already exists; retry after the next second.'
}

try {
  & $pgDump.Source '--format=custom' '--no-owner' '--no-privileges' "--file=$dumpFile" "--dbname=$env:DATABASE_URL"
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) {
    throw "pg_dump failed with exit code $exitCode."
  }
  if (-not (Test-Path -LiteralPath $dumpFile -PathType Leaf) -or (Get-Item -LiteralPath $dumpFile).Length -eq 0) {
    throw 'pg_dump produced a missing or empty file.'
  }

  $dumps = @(Get-ChildItem -LiteralPath $backupDir -File -Filter 'ems-postgres-*.dump' | Sort-Object Name -Descending)
  foreach ($oldDump in ($dumps | Select-Object -Skip $keepCount)) {
    Remove-Item -LiteralPath $oldDump.FullName
  }
  Write-Output "PostgreSQL backup created: $dumpFile"
} catch {
  if (Test-Path -LiteralPath $dumpFile) {
    Remove-Item -LiteralPath $dumpFile -Force
  }
  throw
}
