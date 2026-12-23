$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($request.action -eq 'check') {
    $port = [int]$request.port
    if ($port -lt 1 -or $port -gt 65535) {throw 'invalid port'}
    $pattern = '(?:^|\s)--hub-port(?:=|\s+)"?' + $port + '"?(?:\s|$)'
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='agy.exe'")
    $own = @($processes | Where-Object { $_.CommandLine -match $pattern })
    # Only the sole matching hub can proceed. Classify blockers locally without returning command lines.
    if ($own.Count -ne 1) {
      [Console]::Write('{"error":"unverified"}')
    } elseif ($processes.Count -eq 1) {
      [Console]::Write('{"ok":true}')
    } else {
      $others = @($processes | Where-Object { $_.CommandLine -notmatch $pattern })
      if ($others.Count -eq 1 -and $others[0].CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+"?acp"?(?:\s|$)') {
        [Console]::Write('{"error":"otherAgent"}')
      } elseif ($others.Count -eq 1 -and $others[0].CommandLine -match '(?:^|\s)--hub(?:\s|$)') {
        [Console]::Write('{"error":"otherWindow"}')
      } else {
        [Console]::Write('{"error":"busy"}')
      }
    }
    exit 0
  }
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
public static class AntigravityKeyring {
    // Pin the slot for both the comparison and the write. A migrated legacy slot may still exist.
    static readonly string Target = LoginTarget();
    // No arguments. Return the native slot for this user. Only a missing marker means legacy mode.
    // Propagate access and I/O errors instead of silently writing to the wrong slot.
    static string LoginTarget() {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (String.IsNullOrEmpty(home)) throw new IOException("User profile unavailable");
        var marker = Path.Combine(home, ".gemini", "antigravity-unified-session");
        try {
            if ((File.GetAttributes(marker) & FileAttributes.Directory) != 0) throw new IOException("Invalid session marker");
            return "gemini:antigravity-unified";
        } catch (FileNotFoundException) { return "gemini:antigravity"; }
          catch (DirectoryNotFoundException) { return "gemini:antigravity"; }
    }
    [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredRead(string target, int type, int flags, out IntPtr value);
    [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredWrite(ref Credential value, int flags);
    [DllImport("advapi32.dll")] static extern void CredFree(IntPtr value);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Credential {
        public int Flags; public int Type; public string TargetName; public string Comment;
        public long LastWritten; public int BlobSize; public IntPtr Blob; public int Persist;
        public int AttributeCount; public IntPtr Attributes; public string Alias; public string UserName;
    }
    // Read only the native Antigravity slot. A missing slot is distinct from a Windows API failure.
    public static string Read() {
        IntPtr value;
        if (!CredRead(Target,1,0,out value)) {
            if (Marshal.GetLastWin32Error()==1168) return null;
            throw new Exception("Credential read failed");
        }
        try {
            var credential=(Credential)Marshal.PtrToStructure(value,typeof(Credential));
            if (credential.BlobSize<1 || credential.BlobSize>2560) throw new Exception("Credential size invalid");
            var bytes=new byte[credential.BlobSize];
            Marshal.Copy(credential.Blob,bytes,0,bytes.Length);
            try {return new UTF8Encoding(false,true).GetString(bytes);}
            finally {Array.Clear(bytes,0,bytes.Length);}
        } finally {CredFree(value);}
    }
    // The caller holds the account-switch lock. Refuse an observed native refresh before writing.
    public static bool Exchange(bool missing,string expected,string profile) {
        var current=Read();
        if (missing ? current!=null : !String.Equals(current,expected,StringComparison.Ordinal)) return false;
        var bytes=Encoding.UTF8.GetBytes(profile);
        if (bytes.Length<1 || bytes.Length>2560) throw new Exception("Credential size invalid");
        var pointer=Marshal.AllocHGlobal(bytes.Length);
        try {
            Marshal.Copy(bytes,0,pointer,bytes.Length);
            var credential=new Credential {Type=1,TargetName=Target,UserName="antigravity",Persist=2,BlobSize=bytes.Length,Blob=pointer};
            if(!CredWrite(ref credential,0)) throw new Exception("Credential write failed");
            return true;
        } finally {
            for(int i=0;i<bytes.Length;i++)Marshal.WriteByte(pointer,i,0);
            Array.Clear(bytes,0,bytes.Length);
            Marshal.FreeHGlobal(pointer);
        }
    }
}
'@
  if ($request.action -eq 'read') {
    [Console]::Write((@{profile=[AntigravityKeyring]::Read()} | ConvertTo-Json -Compress))
  } elseif ($request.action -eq 'write' -and $request.profile -is [string]) {
    $expected = if ($null -eq $request.expected) {$null} else {[string]$request.expected}
    if ([AntigravityKeyring]::Exchange(($null -eq $expected),[string]$expected,[string]$request.profile)) {[Console]::Write('{"ok":true}')}
    else {[Console]::Write('{"error":"changed"}')}
  } else {throw 'unsupported action'}
} catch {
  [Console]::Write('{"error":"native"}')
  exit 1
}
