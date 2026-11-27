# Builds the folder you upload to Cloudflare Pages: dist\
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File scripts\build.ps1
#
# Copies only what the website needs. Leaves out tests, database scripts,
# the Edge Function source and local tool settings.

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $root 'dist'

if (-not (Test-Path (Join-Path $root 'js\config.js'))) {
  throw 'js\config.js is missing. Copy js\config.example.js to js\config.js and add your Supabase URL and anon key first.'
}

if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
New-Item -ItemType Directory $dist | Out-Null

Copy-Item (Join-Path $root 'index.html') $dist
Copy-Item (Join-Path $root '_headers') $dist
Copy-Item (Join-Path $root 'css') $dist -Recurse
Copy-Item (Join-Path $root 'js') $dist -Recurse
Remove-Item (Join-Path $dist 'js\config.example.js') -ErrorAction SilentlyContinue

$files = Get-ChildItem $dist -Recurse -File
Write-Host "Built dist\ with $($files.Count) files. Upload this folder to Cloudflare Pages."
