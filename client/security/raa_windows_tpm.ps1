#Requires -Version 5
<#
Rigare AI Agent Windows TPM signing helper (public client component).

TPM (CNG "Microsoft Platform Crypto Provider") 内に ECDSA P-256 の端末署名鍵を保持し、
署名だけを行う。秘密鍵はエクスポート不可 (ExportPolicy = None) で、
ディスク上に平文の鍵ファイルは一切作られない。macOS の Secure Enclave 経路と同じ役割。

標準出力に返すのは base64 のみ:
  init  -> SEC1 非圧縮公開鍵 (0x04 || X || Y, 65 bytes)
  sign  -> IEEE P1363 署名 (r || s, 64 bytes) ※DER 変換は呼び出し側 Python が行う
  info  -> UTF-8 JSON (プロバイダ名と鍵の有無)
#>
param(
  [Parameter(Mandatory=$true)][ValidateSet('init','sign','info')][string]$Operation,
  [Parameter(Mandatory=$true)][string]$KeyName,
  [string]$PayloadB64 = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Core | Out-Null

$provider = New-Object System.Security.Cryptography.CngProvider('Microsoft Platform Crypto Provider')

function Open-DeviceKey([bool]$create) {
  if ([System.Security.Cryptography.CngKey]::Exists($KeyName, $provider)) {
    return [System.Security.Cryptography.CngKey]::Open($KeyName, $provider)
  }
  if (-not $create) { throw 'Rigare AI Agent TPM device key not found' }
  $p = New-Object System.Security.Cryptography.CngKeyCreationParameters
  $p.Provider = $provider
  # エクスポート不可。鍵は TPM から出せない。
  $p.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
  $p.KeyCreationOptions = [System.Security.Cryptography.CngKeyCreationOptions]::None
  $p.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing
  return [System.Security.Cryptography.CngKey]::Create(
    [System.Security.Cryptography.CngAlgorithm]::ECDsaP256, $KeyName, $p)
}

switch ($Operation) {
  'init' {
    $key = Open-DeviceKey $true
    $ecdsa = New-Object System.Security.Cryptography.ECDsaCng($key)
    $q = $ecdsa.ExportParameters($false).Q
    if ($q.X.Length -ne 32 -or $q.Y.Length -ne 32) { throw 'unexpected P-256 public point size' }
    $sec1 = New-Object byte[] 65
    $sec1[0] = 4
    [Array]::Copy($q.X, 0, $sec1, 1, 32)
    [Array]::Copy($q.Y, 0, $sec1, 33, 32)
    [Console]::Out.Write([Convert]::ToBase64String($sec1))
  }
  'sign' {
    if ([string]::IsNullOrEmpty($PayloadB64)) { throw 'sign requires -PayloadB64' }
    $data = [Convert]::FromBase64String($PayloadB64)
    $key = Open-DeviceKey $false
    $ecdsa = New-Object System.Security.Cryptography.ECDsaCng($key)
    $ecdsa.HashAlgorithm = [System.Security.Cryptography.CngAlgorithm]::Sha256
    try {
      $sig = $ecdsa.SignData($data, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
    } catch [System.Management.Automation.MethodException] {
      # 古い .NET Framework では HashAlgorithmName 版の過負荷が無い
      $sig = $ecdsa.SignData($data)
    }
    if ($sig.Length -ne 64) { throw 'unexpected ECDSA signature length' }
    [Console]::Out.Write([Convert]::ToBase64String($sig))
  }
  'info' {
    $exists = [System.Security.Cryptography.CngKey]::Exists($KeyName, $provider)
    $json = '{"provider":"Microsoft Platform Crypto Provider","key_present":' + $exists.ToString().ToLower() + '}'
    [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
  }
}
exit 0
