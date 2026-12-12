# Let the ViperCore server email activation and download keys to buyers,
# through your own Gmail account, sent as onboarding@vipercore.in.
#
# Run it yourself, from the worker folder:   powershell -File scripts\setup-email.ps1
#
# Before you start:
#   1. Gmail > Settings > Accounts and Import > "Send mail as" must list
#      onboarding@vipercore.in (otherwise Gmail rewrites the From address).
#   2. Create a Gmail app password: https://myaccount.google.com/apppasswords
#      (needs 2-Step Verification). It is 16 letters, shown once.
#
# The app password is typed hidden, is never shown or written to disk, and is
# stored only in Cloudflare's secret store. No deploy is needed afterwards.

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

function Read-Secret([string]$prompt) {
  $secure = Read-Host -Prompt $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Put-Secret([string]$name, [string]$value) {
  $value | npx wrangler secret put $name | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not store $name." }
  Write-Host "  stored $name"
}

Write-Host ''
$gmailUser = (Read-Host 'Your Gmail address (the account that sends as onboarding@vipercore.in)').Trim()
if ($gmailUser -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { throw 'That is not an email address. Nothing was changed.' }

$appPassword = (Read-Secret 'Gmail app password (16 letters; typing is hidden, Ctrl+V to paste)') -replace '\s', ''
if ($appPassword.Length -ne 16) { throw 'A Gmail app password has 16 letters. Nothing was changed.' }

Write-Host ''
Write-Host 'Saving'
Put-Secret 'GMAIL_USER' $gmailUser
Put-Secret 'GMAIL_APP_PASSWORD' $appPassword

Write-Host ''
Write-Host 'Done. From the next signup, buyers get their keys by email from'
Write-Host 'onboarding@vipercore.in, and you get a copy.'
