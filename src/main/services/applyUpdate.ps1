# The main process supplies fixed arguments via the environment, never as script text.
$ErrorActionPreference = 'Stop'
$channel = $env:TVBOX_CHANNEL
$mode = $env:TVBOX_MODE
$root = [IO.Path]::GetFullPath($env:TVBOX_ROOT)
$package = [IO.Path]::GetFullPath($env:TVBOX_PACKAGE)
$version = $env:TVBOX_VERSION
$exeName = 'TVBox Desktop.exe'
$exe = Join-Path $root $exeName
$committed = $false
$work = $null
$cleanup = $true

function Assert-TVBoxVersion([string]$path) {
  $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
  if ($info.ProductName -ne 'TVBox Desktop' -or $info.FileVersion -notin @($version, "$version.0")) {
    throw '程序版本与发布版本不符'
  }
}

function Install-TVBoxNsis {
  # The old NSIS uninstaller removes the install directory, including sibling data.
  $data = Join-Path $root 'data'
  $backup = Join-Path $work 'data'
  if ([IO.Directory]::Exists($data)) {
    [IO.Directory]::Move($data, $backup)
    $script:cleanup = $false
  }
  try {
    $setup = Start-Process -FilePath $package -ArgumentList "/S --updated /D=$root" -WindowStyle Hidden -PassThru -Wait
    if ($setup.ExitCode -ne 0) { throw "安装程序退出码 $($setup.ExitCode)" }
    Assert-TVBoxVersion $exe
  } finally {
    if ([IO.Directory]::Exists($backup)) {
      [void][IO.Directory]::CreateDirectory($root)
      [IO.Directory]::Move($backup, $data)
      $script:cleanup = $true
    }
  }
  Start-Process -FilePath $exe -WorkingDirectory $root
}

try {
  $parent = [Diagnostics.Process]::GetProcessById([int]$env:TVBOX_PARENT)
  [void]$parent.Handle
  if ($mode -notin @('nsis','setup')) { throw '更新方式无效' }
  if ([IO.Path]::GetExtension($package) -ne '.exe') { throw '更新仅支持 EXE 安装包' }
  if ($mode -eq 'nsis') {
    if ($root -eq [IO.Path]::GetPathRoot($root) -or $parent.MainModule.FileName -ne $exe) {
      throw '当前程序目录无法原地更新'
    }
    if ($package.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw '请将下载目录设置在应用目录之外'
    }
  }
  if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ne $env:TVBOX_SHA256) {
    throw '更新包校验失败'
  }
  Assert-TVBoxVersion $package
  if ($mode -eq 'nsis') {
    $workParent = [IO.Path]::GetDirectoryName($root)
    $work = Join-Path $workParent ('.tvbox-update-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($work)
  }
  [IO.File]::WriteAllText((Join-Path $channel 'ready'), '')
  $deadline = [DateTime]::UtcNow.AddMinutes(2)
  while (-not [IO.File]::Exists((Join-Path $channel 'apply'))) {
    if ($parent.HasExited -or -not [IO.Directory]::Exists($channel) -or [DateTime]::UtcNow -gt $deadline) { return }
    Start-Sleep -Milliseconds 100
  }
  [IO.File]::WriteAllText((Join-Path $channel 'waiting'), '')
  $committed = $true
  if (-not $parent.WaitForExit(60000)) { throw '应用未能退出，请关闭应用后重试' }

  if ($mode -eq 'nsis') { Install-TVBoxNsis }
  else { Start-Process -FilePath $package }
} catch {
  if ($committed) {
    Add-Type -AssemblyName System.Windows.Forms
    $message = '更新未完成。' + $_.Exception.Message + [Environment]::NewLine + '更新包位置：' + $package
    if (-not $cleanup) { $message += [Environment]::NewLine + '保留的备份：' + $work }
    [void][Windows.Forms.MessageBox]::Show($message, 'TVBox Desktop')
  } else {
    if ([IO.Directory]::Exists($channel)) {
      [IO.File]::WriteAllText((Join-Path $channel 'error'), '准备更新失败，' + $_.Exception.Message)
    }
  }
} finally {
  # Only this run's randomly named staging folder may be removed. Never remove data or an unfinished backup.
  if ($cleanup -and $work -and [IO.Directory]::Exists($work)) {
    $resolved = (Resolve-Path -LiteralPath $work).ProviderPath
    if ([IO.Path]::GetDirectoryName($resolved) -eq $workParent -and
        [IO.Path]::GetFileName($resolved) -match '^\.tvbox-update-[a-f0-9]{32}$' -and
        -not (Test-Path -LiteralPath (Join-Path $resolved 'data'))) {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
