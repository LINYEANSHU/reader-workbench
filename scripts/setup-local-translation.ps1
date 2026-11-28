param([string]$Python = 'python', [string]$RuntimeDirectory = '', [switch]$Repair)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($RuntimeDirectory)) {
  if (-not [string]::IsNullOrWhiteSpace($env:READER_CONFIG_DIR)) {
    $RuntimeDirectory = Join-Path $env:READER_CONFIG_DIR 'translation'
  } else {
    $appData = if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }
    $RuntimeDirectory = Join-Path (Join-Path (Join-Path $appData 'reader-workbench') 'Config') 'translation'
  }
}
$translationArguments = @((Join-Path $PSScriptRoot 'setup-local-translation.py'), '--runtime', $RuntimeDirectory)
if ($Repair) { $translationArguments += '--repair' }
& $Python @translationArguments
exit $LASTEXITCODE
