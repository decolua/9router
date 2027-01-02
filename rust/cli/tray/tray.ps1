param(
  [Parameter(Mandatory)][string]$RouterPath,
  [Parameter(Mandatory)][int]$RouterPid,
  [Parameter(Mandatory)][Net.IPAddress]$Address,
  [Parameter(Mandatory)][ValidateRange(1, 65535)][int]$Port
)

$ErrorActionPreference = 'Stop'
if (![Environment]::UserInteractive -or ![Console]::IsInputRedirected -or ![Console]::IsOutputRedirected) {
  throw 'Interactive desktop and private pipes required'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
# Visible alone does not mean Explorer accepted the icon.
Add-Type -ReferencedAssemblies System.Windows.Forms.dll -TypeDefinition @'
using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class TrayRegistration {
  [DllImport("user32.dll")]
  static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")]
  static extern bool SetProcessDPIAware();
  public static void EnableDpiAwareness() {
    try {
      if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero ||
          SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero) return;
    } catch (EntryPointNotFoundException) {
      // Older Windows versions support only process-wide scaling.
    }
    SetProcessDPIAware();
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Identifier { public int size; public IntPtr window; public int id; public Guid guid; }
  [StructLayout(LayoutKind.Sequential)]
  struct Bounds { public int left, top, right, bottom; }
  [DllImport("shell32.dll", ExactSpelling=true)]
  static extern int Shell_NotifyIconGetRect(ref Identifier icon, out Bounds bounds);
  public static bool Exists(NotifyIcon icon) {
    const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
    Type type = typeof(NotifyIcon);
    NativeWindow window = (NativeWindow)type.GetField("window", flags).GetValue(icon);
    Identifier key = new Identifier {
      size = Marshal.SizeOf(typeof(Identifier)), window = window.Handle,
      id = (int)type.GetField("id", flags).GetValue(icon)
    };
    Bounds bounds;
    return key.window != IntPtr.Zero && Shell_NotifyIconGetRect(ref key, out bounds) >= 0;
  }
}
'@

function Send-Event([byte]$value) {
  $script:pipe.WriteByte($value)
  $script:pipe.Flush()
}
function Get-LoginEntry {
  $app = [Diagnostics.Process]::GetProcessById($RouterPid)
  try {
    if ($app.MainModule.FileName -cne $RouterPath -or $RouterPath -notmatch '^[A-Za-z]:\\' -or
        $RouterPath -match '[%"\x00-\x1f]' -or ![IO.File]::Exists($RouterPath)) { throw 'Invalid application' }
  } finally { $app.Dispose() }
  $dir = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
  if (!$dir -or $dir -notmatch '^[A-Za-z]:\\') { throw 'Startup unavailable' }
  $folder = [IO.DirectoryInfo]::new($dir)
  while ($null -ne $folder) {
    if (!$folder.Exists -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe folder' }
    $folder = $folder.Parent
  }
  $path = [IO.Path]::Combine($dir, '9router.vbs')
  $body = 'Set WshShell = CreateObject("WScript.Shell")' + "`r`n" +
          ('WshShell.Run """{0}"" --tray --skip-update", 0, False' -f $RouterPath) + "`r`n"
  $encoding = [Text.Encoding]::Unicode
  [byte[]]$bytes = $encoding.GetPreamble() + $encoding.GetBytes($body)
  $entry = [IO.FileInfo]::new($path)
  $exists = [IO.Directory]::GetFileSystemEntries($dir, $entry.Name).Length -gt 0
  $legacy = $null
  if ($exists) {
    if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Length -gt 16384) {
      throw 'Unsafe Startup entry'
    }
    $raw = [IO.File]::ReadAllBytes($path)
    if ([Convert]::ToBase64String($raw) -cne [Convert]::ToBase64String($bytes)) {
      $text = [Text.UTF8Encoding]::new($false, $true).GetString($raw)
      $pattern = '\ASet WshShell = CreateObject\("WScript\.Shell"\)\nWshShell\.Run """([A-Za-z]:\\[^"%\x00-\x1f]+\\node\.exe)"" ""([A-Za-z]:\\[^"%\x00-\x1f]+\\node_modules\\9router\\cli\.js)"" --tray --skip-update", 0, False\n\z'
      if ($text -cnotmatch $pattern) { throw 'Unrecognized Startup entry' }
      foreach ($file in @($Matches[1], $Matches[2])) {
        if ([IO.Path]::GetFullPath($file) -cne $file) { throw 'Invalid Startup path' }
      }
      $legacy = [Convert]::ToBase64String($raw)
    }
  }
  return @{ Path = $path; Bytes = $bytes; Enabled = $exists; Legacy = $legacy }
}
function Update-LoginItem {
  try {
    $state = Get-LoginEntry
    $script:login.Checked = $state.Enabled
    $script:login.Text = if ($state.Legacy) { 'Migrate Auto-start from Node' } elseif ($state.Enabled) { 'Auto-start Enabled' } else { 'Enable Auto-start' }
    $script:login.Enabled = $script:ready
  } catch {
    $script:login.Checked = $false
    $script:login.Text = 'Auto-start unavailable (check Startup folder)'
    $script:login.Enabled = $false
  }
}
function Set-LoginItem {
  if (!$script:ready -or $script:closed.IsCompleted) { return }
  try {
    $wasEnabled = $script:login.Checked
    $before = Get-LoginEntry
    $action = if ($before.Legacy) { 'Replace Node' } elseif ($wasEnabled) { 'Disable' } else { 'Enable' }
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "$action auto-start at sign-in for this application?`n$RouterPath`n--tray --skip-update (default network settings)",
      '9Router', 'YesNo', 'Question', 'Button2')
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes -or $script:closed.IsCompleted) { return }
    $entry = Get-LoginEntry
    if ($entry.Enabled -ne $wasEnabled -or $entry.Legacy -cne $before.Legacy -or $entry.Path -cne $before.Path) { throw 'Startup changed' }
    if ($wasEnabled -and !$entry.Legacy) {
      [IO.File]::Delete($entry.Path)
    } else {
      $tmp = $entry.Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
      $file = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
      try {
        try { $file.Write($entry.Bytes, 0, $entry.Bytes.Length); $file.Flush($true) }
        finally { $file.Dispose() }
        if ($entry.Legacy) {
          $backup = $entry.Path + '.' + [Guid]::NewGuid().ToString('N') + '.node-backup'
          if ((Get-LoginEntry).Legacy -cne $entry.Legacy) { throw 'Startup changed' }
          [IO.File]::Replace($tmp, $entry.Path, $backup)
        } else { [IO.File]::Move($tmp, $entry.Path) }
      } finally { [IO.File]::Delete($tmp) }
    }
    $after = Get-LoginEntry
    if ($after.Legacy -or $after.Enabled -ne ([bool]$entry.Legacy -or !$wasEnabled)) { throw 'Startup not changed' }
  } catch {
    $script:icon.ShowBalloonTip(3000, '9Router', 'Cannot change auto-start. Check the Startup folder.', 'Warning')
  } finally { Update-LoginItem }
}
function Open-Dashboard {
  if ($script:ready -and !$script:closed.IsCompleted) {
    try { Start-Process -FilePath $script:dashboard -ErrorAction Stop }
    catch { $script:icon.ShowBalloonTip(3000, '9Router', 'Cannot open dashboard', 'Warning') }
  }
}
$script:ready = $false
$ownsTray = $false
$trayMutex = [System.Threading.Mutex]::new($false, 'Local\9Router.Rust.Tray')
try {
  # Allow the previous tray to release its mutex during a launcher restart.
  $handoffTimeoutMs = 2500
  try { $ownsTray = $trayMutex.WaitOne($handoffTimeoutMs) }
  catch [System.Threading.AbandonedMutexException] { $ownsTray = $true }
  if (!$ownsTray) { return }

  [TrayRegistration]::EnableDpiAwareness()
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $script:pipe = [Console]::OpenStandardOutput()
  $parent = [Console]::OpenStandardInput()
  $script:closed = $parent.ReadAsync([byte[]]::new(1), 0, 1)
  $hostLiteral = $Address.ToString()
  if ($Address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6) {
    if ($Address.ScopeId -ne 0) { throw 'Scoped dashboard address' }
    $hostLiteral = "[$hostLiteral]"
  }
  $script:dashboard = "http://${hostLiteral}:$Port/dashboard"
  $script:icon = New-Object System.Windows.Forms.NotifyIcon
  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $timer = New-Object System.Windows.Forms.Timer
  # Keep the original ICO inside the verified script.
  $iconBytes = [Convert]::FromBase64String("AAABAAEAICAAAAEAIACzAwAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAAAZiS0dEAP8A/wD/oL2nkwAAA2hJREFUWIXF1c9rnEUcx/H3zD7ZZJs066aJiQRLY5pGTCBB/FHFBrwJzUGEUGqEUrUGxCIoUqR/QEFjQXrQRvCi8WD1oBAD9tBTwaLQhaSh2NQoTWKTmibbZLN5drPPx8PGpz/SkFkp2bk8PDPz8Hpm5jvfr2Gt6eju8kws1SejVxXQLqiUQAhpbY5A4VPhOxv03/2d0oHMqJEGs97CQMspfAADsHx8RyM5MyTouB/yAPB7vidZpkj3o5/PTZnCyhcubCFeGAuUDKKpvTYTS/VtOS4hQ6fJVR/xhHq3HA/7TK8l4InS4CDRbgNDVYlwhKpsCXEksKXEAbz/hRtL9LG9eA83g1dBbnacld/Po1W/KFwCr1g82rKP+MFP8Wp3cWfLp2a4+e0xli7+4IwLsMXhL1Dz9nchrmyGID0PQCReT92bX1L51CvO+FoMuG67Id7Tj4mUAZAaOsHkB01cO9bM7BeH0KoPxlJ78CQmVu2EC2GdcMCrfxyvYQ8A/pXzpH76iGDVR4FIX/yRW+dOA2BjcaqeOeCE33ULNot2G28Izzs7PbYu2v1rI+F4rHWfc2KzLjhAfnEuBKI7O9dFe3Rnx+3x+j3OucW64BJkp0fJz08BUN70NDU9J4hU1UI0xvau14m/2Bf+gN1W7ZxbzOy7NdoM/68/1rGfuiNfgTHc2xZ/+55trV1EtteRuzHB1eOdm+Ib3oKNMlw6OcTMZwfI/n05hJXPsXDuNDOD72ErEwCsLv7jnFu8YtPr8uhZ0iM/Y+MN2Io4uflJ8itpync9ibEeAP7UmBMugeeK40VJ7P8QDAQraW4Of4IWrodzH+o6fPs4Rs461xPPubCsZqlofpaK3c8Bhcw3N9RPPrdMousN4s+/Vlj99GUWk8NOuARm6mhCm+IUrlpZYxuN7w9jY9XrghAg8NP8dfJl0lcvOOGwlgdccAH+5CUm+18iM/7LOjzzx6/8+XF3UbgEZvKdwg4UW8+92ibKH2lFAn9mHP/6uPO237ng+96CzXAJcjcmyM5OOEf7RnFmhZaKxdmgv1hccMsKxkqEg8yYJeDrUuAS5A2DNustDAiSW40Lkgl/acC2nMIvU6RbgZJbiZtI0N12hmxY1i71EC3fUf1WINMr0S5U9WBxLUl2JDB8k/CXBtrOkAX4F5zd6+52Xg9iAAAAAElFTkSuQmCC")
  $iconStream = [IO.MemoryStream]::new($iconBytes, $false)
  $trayImage = [System.Drawing.Icon]::new($iconStream)
  $script:icon.Icon = $trayImage
  $script:icon.Text = "9Router - Port $Port"
  $script:icon.ContextMenuStrip = $menu
  $portItem = $menu.Items.Add("9Router (Port $Port)")
  $portItem.Enabled = $false
  $portItem.ToolTipText = 'Server is running'
  $openItem = $menu.Items.Add('Open Dashboard')
  $openItem.ToolTipText = 'Open in browser'
  $openItem.Add_Click({ Open-Dashboard })
  $script:login = $menu.Items.Add('Auto-start')
  $script:login.ToolTipText = 'Run on OS startup'
  $script:login.Enabled = $false
  $script:login.Add_Click({ Set-LoginItem })
  $menu.Add_Opening({ Update-LoginItem })
  $quitItem = $menu.Items.Add('Quit')
  $quitItem.ToolTipText = 'Stop server and exit'
  $quitItem.Add_Click({
    if (!$script:ready -or $script:closed.IsCompleted) { return }
    $script:ready = $false
    $timer.Stop()
    try { Send-Event 81 } # Q
    catch { $script:trayError = $_ }
    finally { [System.Windows.Forms.Application]::ExitThread() }
  })
  $script:icon.Add_DoubleClick({ Open-Dashboard })
  $script:registrationGraceMs = 5000
  $script:missing = [System.Diagnostics.Stopwatch]::new()
  $script:trayError = $null
  $timer.Interval = 200
  $timer.Add_Tick({
    try {
      if ($script:closed.IsCompleted) { [System.Windows.Forms.Application]::ExitThread(); return }
      if ([TrayRegistration]::Exists($script:icon)) {
        $script:missing.Reset()
        if (!$script:ready) {
          Send-Event 82 # R
          $script:ready = $true
        }
        return
      }
      if (!$script:ready) { return }
      # Allow WinForms to register the icon again after Explorer restarts.
      $script:missing.Start()
      if ($script:missing.ElapsedMilliseconds -lt $script:registrationGraceMs) { return }
      $script:trayError = 'Tray icon registration lost'
    } catch {
      $script:trayError = $_
    }
    $script:ready = $false
    [System.Windows.Forms.Application]::ExitThread()
  })
  if ($script:closed.IsCompleted) { return }
  $script:icon.Visible = $true
  $timer.Start()
  [System.Windows.Forms.Application]::Run()
  if ($null -ne $script:trayError) { throw $script:trayError }
} finally {
  try {
    if ($ownsTray) {
      $script:ready = $false
      $cleanupError = $null
      if ($null -ne $script:icon) {
        try { $script:icon.Visible = $false }
        catch { $cleanupError = $_ }
      }
      foreach ($resource in @($timer, $script:icon, $trayImage, $iconStream, $menu, $parent, $script:pipe)) {
        if ($null -eq $resource) { continue }
        try { $resource.Dispose() }
        catch { if ($null -eq $cleanupError) { $cleanupError = $_ } }
      }
      if ($null -ne $cleanupError) { throw $cleanupError }
    }
  } finally {
    try { if ($ownsTray) { $trayMutex.ReleaseMutex() } }
    finally { $trayMutex.Dispose() }
  }
}
