# Switch ViperCore's Razorpay billing from Test Mode to Live Mode.
#
# Run it yourself, from the worker folder:   powershell -File scripts\go-live.ps1
#
# It asks for the two live key values and never shows or saves them anywhere
# except Cloudflare's secret store. Before you start, have the Razorpay
# dashboard open in LIVE mode with:
#   - Account & Settings > Websites & API keys > Generate Key (keep the box open)
#   - Account & Settings > Webhooks > Add New Webhook, with the URL
#     https://vipercore-worker.alstondmendonca.workers.dev/billing/razorpay-webhook
#     and every subscription.* event ticked. Leave the Secret box empty for now.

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
Write-Host 'Step 1 of 3: webhook secret'
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$webhookSecret = -join ($bytes | ForEach-Object { $_.ToString('x2') })
Set-Clipboard -Value $webhookSecret
Write-Host '  A new secret is on your clipboard.'
Write-Host '  In the Razorpay Webhook Setup box (LIVE mode): click Secret, press Ctrl+V, click Create Webhook.'
Read-Host '  Press Enter here once the webhook is created' | Out-Null

Write-Host ''
Write-Host 'Step 2 of 3: live API key (typing is hidden; right-click or Ctrl+V to paste)'
$keyId = Read-Secret '  Key Id (starts with rzp_live_)'
if ($keyId -notlike 'rzp_live_*') { throw 'That is not a live key id. Nothing was changed.' }
$keySecret = Read-Secret '  Key Secret'
if (-not $keySecret) { throw 'The key secret was empty. Nothing was changed.' }

Write-Host ''
Write-Host 'Step 3 of 3: saving and deploying'
Put-Secret 'RAZORPAY_KEY_ID' $keyId
Put-Secret 'RAZORPAY_KEY_SECRET' $keySecret
Put-Secret 'RAZORPAY_WEBHOOK_SECRET' $webhookSecret
Set-Clipboard -Value ' '

# Plan ids belong to one mode: make the LIVE line the active one.
$toml = Get-Content wrangler.toml -Raw
if ($toml -match '(?m)^# LIVE: (RAZORPAY_PLANS = .*)$') {
  $toml = $toml -replace '(?m)^(RAZORPAY_PLANS = .*)$', '# TEST: $1'
  $toml = $toml -replace '(?m)^# LIVE: (RAZORPAY_PLANS = .*)$', '$1'
  [IO.File]::WriteAllText((Join-Path (Get-Location) 'wrangler.toml'), $toml, (New-Object Text.UTF8Encoding $false))
  Write-Host '  switched wrangler.toml to the live plan ids'
} else {
  Write-Host '  wrangler.toml already uses the live plan ids'
}

npx wrangler deploy | Select-String -Pattern 'Version ID|error'
if ($LASTEXITCODE -ne 0) { throw 'Deploy failed. The secrets are stored; run "npx wrangler deploy" again.' }

Write-Host ''
Write-Host 'Done. Razorpay is live. Real payments now work on vipercore.in/buy.'
