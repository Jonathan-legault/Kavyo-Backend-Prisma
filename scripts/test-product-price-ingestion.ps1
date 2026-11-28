# Kavyo file-based ingestion end-to-end local smoke test.
# Runs only on the feature branch and only against 127.0.0.1/kavyo_file_ingestion_test.
# No production access, no deletes, no GitHub operations.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repo
$db = 'kavyo_file_ingestion_test'
$psql = 'C:\Program Files\PostgreSQL\18\bin\psql.exe'
$dump = 'C:\Program Files\PostgreSQL\18\bin\pg_dump.exe'
if (-not (Test-Path $psql) -or -not (Test-Path $dump)) { throw 'PostgreSQL 18 psql/pg_dump not found' }
$branch = (& git branch --show-current).Trim()
if ($LASTEXITCODE -ne 0 -or $branch -ne 'feature/file-product-price-ingestion') { throw "Wrong Git branch: $branch" }
if (-not (Test-Path 'scripts/import-product-price-file.ts')) { throw 'Importer not found' }
if (-not (Test-Path 'test/product-price-file.spec.ts')) { throw 'Test file not found' }
if (-not (Test-Path 'node_modules')) { throw 'Run npm ci in this branch first (not done automatically)' }
if ($env:DATABASE_URL) { throw 'Refusing pre-existing DATABASE_URL; use a clean PowerShell session' }
if (Test-Path '.env') { throw 'Refusing .env: verify database target manually before testing' }

$secure = Read-Host 'Local postgres password (not displayed)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
$env:PGPASSWORD = $password
$env:DATABASE_URL = 'postgresql://postgres:' + [uri]::EscapeDataString($password) + '@127.0.0.1:5432/' + $db
Remove-Variable password
function Invoke-Psql([string]$database,[string]$query) {
    $result = & $psql -X -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U postgres -d $database -At -c $query
    if ($LASTEXITCODE -ne 0) { throw 'psql command failed' }
    return $result
}
function Run([string]$description,[scriptblock]$action) {
    Write-Host "`n=== $description ===" -ForegroundColor Cyan
    & $action
    if ($LASTEXITCODE -ne 0) { throw "FAILED: $description (exit $LASTEXITCODE)" }
}
try {
    $identity = Invoke-Psql 'postgres' 'SELECT current_database(), current_user;'
    if ($identity -ne 'postgres|postgres') { throw "Unexpected postgres identity: $identity" }
    $exists = Invoke-Psql 'postgres' "SELECT COUNT(*) FROM pg_database WHERE datname = '$db';"
    if ($exists -eq '0') {
        Write-Host "Creating dedicated local database $db"
        [void](Invoke-Psql 'postgres' "CREATE DATABASE $db;")
    } elseif ($exists -ne '1') { throw 'Unexpected database lookup result' }
    $verified = Invoke-Psql $db 'SELECT current_database(), current_schema();'
    if ($verified -ne "$db|public") { throw "Database identity mismatch: $verified" }
    Run 'Prisma migrations' { & npx prisma migrate deploy }
    Run 'Generate Prisma client' { & npx prisma generate }
    Run 'Seed demo stores (separate test DB only)' { & npx tsx prisma/seed.ts }
    Run 'CSV unit tests' { & npx vitest run test/product-price-file.spec.ts }
    Run 'TypeScript checks' { & npx tsc --noEmit }
    $storeIds = @(Invoke-Psql $db 'SELECT id FROM stores WHERE is_active=true ORDER BY id LIMIT 2;')
    if ($storeIds.Count -ne 2) { throw 'Expected two local seeded stores' }
    $csvFile = 'data/imports/kavyo-product-prices-v1.smoke.csv'
    if (-not (Test-Path $csvFile)) {
        @(
            'source_record_id,data_type,product_id,external_product_key,product_name,brand,quantity_value,quantity_unit,barcode,store_id,regular_price,sale_price,observed_at,source_url'
            "KAVYO-SMOKE-001-A,SYNTHETIC,,KAVYO-SMOKE-001,Kavyo Demo Rice 500 g,Kavyo Demo,500,g,,$($storeIds[0]),3.49,,2026-11-28T18:00:00Z,"
            "KAVYO-SMOKE-001-B,SYNTHETIC,,KAVYO-SMOKE-001,Kavyo Demo Rice 500 g,Kavyo Demo,500,g,,$($storeIds[1]),3.89,,2026-11-28T18:00:00Z,"
        ) | Set-Content -Path $csvFile -Encoding UTF8
    } else {
        Write-Host 'Keeping existing smoke CSV for idempotency; please inspect if this is an unexpected rerun'
    }
    Run 'Importer dry-run (read-only)' { & npx tsx scripts/import-product-price-file.ts "--file=$csvFile" '--report=data/imports/kavyo-smoke-dry-run.json' }
    $backupDir = 'data/imports/local-test-backups'
    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
    $backupFile = Join-Path $backupDir ('kavyo-file-test-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.dump')
    Write-Host "`n=== Back up test DB: $backupFile ===" -ForegroundColor Cyan
    & $dump -w -h 127.0.0.1 -p 5432 -U postgres -d $db -Fc -f $backupFile
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $backupFile)) { throw 'Backup failed, refusing writes' }
    Run 'Controlled import (disposable local DB)' { & npx tsx scripts/import-product-price-file.ts "--file=$csvFile" '--write' '--backup-confirmed' '--report=data/imports/kavyo-smoke-import.json' }
    Run 'Idempotency: import the same file again' { & npx tsx scripts/import-product-price-file.ts "--file=$csvFile" '--write' '--backup-confirmed' '--report=data/imports/kavyo-smoke-repeat.json' }
    $result = Invoke-Psql $db "SELECT (SELECT count(*) FROM products WHERE catalog_key='KAVYO_FILE_DEMO:KAVYO-SMOKE-001'), (SELECT count(*) FROM price_observations po JOIN source_systems ss ON ss.id=po.source_system_id WHERE ss.name='KAVYO_FILE_DEMO' AND po.source_record_id LIKE 'KAVYO-SMOKE-001-%');"
    Write-Host "`nReconciliation product_count|observation_count: $result"
    if ($result -ne '1|2') { throw 'FAILED: expected exactly 1 synthetic product and 2 synthetic observations' }
    Write-Host "`nPASS: isolated database, migration, CSV validation, dry-run, import, reimport, integrity" -ForegroundColor Green
    Write-Host 'No Railway or main branch changes were made.'
} finally {
    Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
