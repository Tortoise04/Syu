<#
  Plan section 24: single-image OCR using the built-in Windows.Media.Ocr engine.
  Usage: powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/ocr-win.ps1 -Path <image> -Out <json>
  Output: {"text":"...","lang":"zh-Hans-CN"} or {"error":"..."} as UTF-8 without BOM; exit code 1 on failure.
  Note: must run under Windows PowerShell 5.1 (powershell.exe); pwsh 7 has no WinRT projection.
  The image is read into memory and handed over as a stream: StorageFile.GetFileFromPathAsync is
  rejected for files outside the app-accessible locations on this machine (Access denied, 0x10).
  Keep this file pure ASCII: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
#>
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'

function Write-Result($data, [int]$code) {
  $json = $data | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))
  exit $code
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

  $asTaskMethod = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
  if ($null -eq $asTaskMethod) { throw 'WindowsRuntimeSystemExtensions.AsTask not found' }

  function Await($operation, $resultType) {
    $task = $asTaskMethod.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait(-1) | Out-Null
    return $task.Result
  }

  if (-not (Test-Path -LiteralPath $Path)) { throw "image not found: $Path" }

  $bytes = [System.IO.File]::ReadAllBytes($Path)
  $memory = New-Object System.IO.MemoryStream
  $memory.Write($bytes, 0, $bytes.Length)
  $memory.Position = 0
  $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)

  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = $null
  try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() } catch { $engine = $null }
  if ($null -eq $engine) {
    $lang = [Windows.Globalization.Language]::new('zh-Hans-CN')
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  }
  if ($null -eq $engine) { throw 'no OCR recognizer language available (need zh-Hans-CN)' }

  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  Write-Result @{ text = $result.Text; lang = $engine.RecognizerLanguage.LanguageTag } 0
}
catch {
  $msg = $_.Exception.Message
  $inner = $_.Exception.InnerException
  while ($null -ne $inner) {
    $msg = $msg + ' | ' + $inner.Message
    $inner = $inner.InnerException
  }
  Write-Result @{ error = $msg } 1
}
