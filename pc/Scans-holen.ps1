# Copies new scan files from the Quest's Download folder to the PC (USB cable, MTP).
# No developer mode, no adb. Nothing on the headset is changed or deleted.
param(
  [string]$Target = (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'Scans'),
  [int]$TimeoutSec = 300
)
$ErrorActionPreference = 'Stop'
$types = '.zip', '.ply', '.obj', '.stl', '.step', '.csv'
$names = '^(Raum|Kleine_Objekte|Mittelgrosse_Objekte)_'

$shell = New-Object -ComObject Shell.Application
$quest = $shell.NameSpace(17).Items() | Where-Object { $_.Name -match 'Quest' -and -not $_.IsFileSystem } | Select-Object -First 1
if (-not $quest) {
  Write-Host 'Keine Quest gefunden.' -ForegroundColor Yellow
  Write-Host '1. USB-Kabel anstecken  2. Quest aufsetzen und "Zugriff auf Daten erlauben" antippen  3. nochmal starten'
  exit 1
}
$download = $null
foreach ($storage in $quest.GetFolder.Items()) {
  $download = $storage.GetFolder.Items() | Where-Object { $_.IsFolder -and $_.Name -match '^Downloads?$' } | Select-Object -First 1
  if ($download) { break }
}
if (-not $download) {
  Write-Host 'Quest gefunden, aber kein Zugriff auf den Speicher. In der Quest "Zugriff auf Daten erlauben" antippen.' -ForegroundColor Yellow
  exit 1
}

New-Item -ItemType Directory -Force $Target | Out-Null
$dest = $shell.NameSpace((Resolve-Path $Target).Path)
$new = 0
foreach ($item in $download.GetFolder.Items()) {
  # the Explorer may hide extensions in .Name, the property has the full name
  $name = $item.ExtendedProperty('System.FileName')
  if (-not $name) { $name = $item.Name }
  $ext = [IO.Path]::GetExtension($name).ToLower()
  if ($item.IsFolder -or $name -notmatch $names -or $types -notcontains $ext) { continue }
  $out = Join-Path $Target $name
  if (Test-Path -LiteralPath $out) { continue }
  Write-Host "Kopiere $name ..."
  $dest.CopyHere($item, 16)
  # CopyHere returns immediately: wait until the size stays the same and the file is free
  $size = -1; $ok = $false; $end = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $end) {
    Start-Sleep -Milliseconds 700
    if (-not (Test-Path -LiteralPath $out)) { continue }
    $s = (Get-Item -LiteralPath $out).Length
    if ($s -gt 0 -and $s -eq $size) {
      try { [IO.File]::Open($out, 'Open', 'Read', 'None').Close(); $ok = $true; break } catch { }
    }
    $size = $s
  }
  if (-not $ok) { Remove-Item -LiteralPath $out -ErrorAction SilentlyContinue; Write-Host "  $name nicht vollstaendig kopiert." -ForegroundColor Red; continue }
  $new++
}
foreach ($zip in Get-ChildItem -LiteralPath $Target -Filter *.zip) {
  $dir = Join-Path $Target $zip.BaseName
  if (-not (Test-Path -LiteralPath $dir)) { Expand-Archive -LiteralPath $zip.FullName -DestinationPath $dir }
}
if ($new) { Write-Host "$new neue Datei(en) in $Target" -ForegroundColor Green; Invoke-Item $Target }
else { Write-Host "Keine neuen Scans auf der Quest. Ordner: $Target" }
