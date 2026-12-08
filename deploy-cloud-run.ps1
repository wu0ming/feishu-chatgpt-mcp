[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z][a-z0-9-]{4,28}[a-z0-9]$')][string]$ProjectId,
  [Parameter(Mandatory)][ValidatePattern('^cli_[a-z0-9]+$')][string]$FeishuAppId,
  [ValidatePattern('^[a-z]+-[a-z0-9]+[0-9]$')][string]$Region = 'us-central1'
)

$ErrorActionPreference = 'Stop'
$service = 'feishu-mcp'
$runtimeAccount = "feishu-mcp-runtime@$ProjectId.iam.gserviceaccount.com"
$bindings = [ordered]@{
  FEISHU_APP_SECRET = 'feishu-app-secret'
  SITE_RELAY_TOKEN = 'mcp-site-relay'
  ADMIN_TOKEN = 'mcp-operator'
  TOKEN_ENCRYPTION_KEY = 'feishu-token-encryption'
}

$secretSettings = foreach ($binding in $bindings.GetEnumerator()) {
  $version = gcloud secrets versions list $binding.Value --project=$ProjectId --filter='state=ENABLED' --sort-by='~createTime' --limit=1 --format='value(name)' --quiet
  if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+$') {
    throw "Secret $($binding.Value) has no readable, enabled version. See README.md."
  }
  "$($binding.Key)=$($binding.Value):$version"
}

$tag = [Guid]::NewGuid().ToString('N')
$image = "${Region}-docker.pkg.dev/$ProjectId/feishu-mcp/backend:$tag"
$backend = Join-Path $PSScriptRoot 'backend'
gcloud builds submit $backend --project=$ProjectId --region=$Region --tag=$image --quiet
if ($LASTEXITCODE -ne 0) { throw 'Cloud Build did not finish successfully.' }

$runArgs = @(
  'run', 'deploy', $service, "--project=$ProjectId", "--region=$Region", "--image=$image",
  "--service-account=$runtimeAccount", "--set-env-vars=FEISHU_APP_ID=$FeishuAppId",
  "--set-secrets=$($secretSettings -join ',')",
  '--no-invoker-iam-check', '--ingress=all', '--min=0', '--max=1',
  '--cpu=1', '--memory=512Mi', '--cpu-throttling', '--timeout=60s',
  '--concurrency=8', '--port=8080', '--quiet', '--format=value(status.url)'
)
gcloud @runArgs
if ($LASTEXITCODE -ne 0) { throw 'Cloud Run deployment failed.' }
