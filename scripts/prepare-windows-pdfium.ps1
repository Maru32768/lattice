#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'PDFium preparation requires Windows.' }

$repoRoot = Split-Path -Parent $PSScriptRoot
$tag = 'chromium/8179'
$slug = $tag -replace '/', '-'
$url = "https://github.com/bblanchon/pdfium-binaries/releases/download/$tag/pdfium-win-x64.tgz"
$expectedSha256 = '836a77c9053f624839c66010cddea7b675628a36b8831d2330178bb169d241b6'

$pdfiumDir = Join-Path $repoRoot 'target/pdfium'
$versionDir = Join-Path $pdfiumDir $slug
$archive = Join-Path $versionDir 'pdfium-win-x64.tgz'
$dllDest = Join-Path $pdfiumDir 'pdfium.dll'
$licensesDest = Join-Path $pdfiumDir 'PDFIUM_LICENSES.txt'
$stampFile = Join-Path $pdfiumDir 'version.txt'

[IO.Directory]::CreateDirectory($versionDir) | Out-Null

$stampRaw = if (Test-Path -LiteralPath $stampFile -PathType Leaf) { Get-Content -LiteralPath $stampFile -Raw } else { $null }
$stampVal = if ($null -ne $stampRaw) { $stampRaw.Trim() } else { '' }
$upToDate = (Test-Path -LiteralPath $dllDest -PathType Leaf) -and
    (Test-Path -LiteralPath $licensesDest -PathType Leaf) -and
    ($stampVal -eq "$tag|$expectedSha256")

if (-not $upToDate) {
    $download = $null
    try {
        if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
            $download = Join-Path $versionDir ('pdfium.' + [guid]::NewGuid().ToString('N') + '.tgz')
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            Write-Output "Downloading PDFium $tag ($url)..."
            Invoke-WebRequest -Uri $url -OutFile $download -UseBasicParsing
        }

        $candidate = if ($download) { $download } else { $archive }
        $actual = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expectedSha256) {
            throw "PDFium SHA-256 mismatch: expected $expectedSha256, got $actual."
        }
        if ($download) {
            Move-Item -LiteralPath $download -Destination $archive -Force
            $download = $null
        }

        $extractDir = Join-Path $versionDir 'extract'
        if (Test-Path -LiteralPath $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force }
        [IO.Directory]::CreateDirectory($extractDir) | Out-Null
        & tar -xzf $archive -C $extractDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to extract $archive." }

        $dllSrc = Join-Path $extractDir 'bin/pdfium.dll'
        if (-not (Test-Path -LiteralPath $dllSrc -PathType Leaf)) {
            throw "Extracted PDFium archive did not contain bin/pdfium.dll."
        }
        Copy-Item -LiteralPath $dllSrc -Destination $dllDest -Force
        $sections = New-Object System.Collections.Generic.List[string]
        $licSrc = Join-Path $extractDir 'LICENSE'
        if (Test-Path -LiteralPath $licSrc -PathType Leaf) {
            $sections.Add("==== bblanchon/pdfium-binaries ($tag) LICENSE ====`n" + [IO.File]::ReadAllText($licSrc, [Text.UTF8Encoding]::new($false)).Trim())
        }
        $licDir = Join-Path $extractDir 'licenses'
        if (Test-Path -LiteralPath $licDir -PathType Container) {
            foreach ($f in (Get-ChildItem -LiteralPath $licDir -File | Sort-Object Name)) {
                $sections.Add("==== licenses/$($f.Name) ====`n" + [IO.File]::ReadAllText($f.FullName, [Text.UTF8Encoding]::new($false)).Trim())
            }
        }
        if ($sections.Count -eq 0) {
            throw "Extracted PDFium archive did not contain LICENSE files."
        }
        [IO.File]::WriteAllText($licensesDest, ($sections -join "`n`n") + "`n", [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($stampFile, "$tag|$expectedSha256`n", [Text.UTF8Encoding]::new($false))
        Write-Output "Prepared PDFium $tag at $dllDest."
    } finally {
        if ($download -and (Test-Path -LiteralPath $download -PathType Leaf)) {
            Remove-Item -LiteralPath $download -Force
        }
    }
} else {
    Write-Output "PDFium $tag is already prepared at $dllDest."
}

$nsh = @"
!define LATTICE_PDFIUM_DLL "$([IO.Path]::GetFullPath($dllDest).Replace('$', '$$').Replace('"', '$\"'))"
!define LATTICE_PDFIUM_LICENSES "$([IO.Path]::GetFullPath($licensesDest).Replace('$', '$$').Replace('"', '$\"'))"
"@
[IO.File]::WriteAllText((Join-Path $pdfiumDir 'pdfium.nsh'), $nsh + "`n", [Text.UTF8Encoding]::new($true))
