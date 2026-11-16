// MIT. Windows-only process lifetime guard. No shell, networking, credentials or persistent service.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Globalization;

internal static class WorkerGuard
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting { public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime; public uint PageFaults, Processes, ActiveProcesses, TerminatedProcesses; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedCount;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr job, int info, out Accounting value, uint size, IntPtr length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    /// <summary>Quote one Windows CRT argument; input is literal argv, return includes quotes; never invokes a shell.</summary>
    private static string Quote(string value) {
        StringBuilder result = new StringBuilder("\""); int slashes = 0;
        foreach (char ch in value) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') { result.Append('\\', slashes * 2 + 1); result.Append(ch); }
            else { result.Append('\\', slashes); result.Append(ch); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
    }
    /// <summary>Run argv[0] and remaining args suspended until assigned to our kill-on-close job. Return the real exit code; setup failures fail closed.</summary>
    private static string JobName(string id) { return "Local\\CodexTeamWorker-" + Guid.Parse(id).ToString(); }
    /// <summary>Stop only the cryptographically identified original job under its startup mutex; optionally require a live job. Return zero only after all contained processes stop.</summary>
    private static int StopJob(string id, bool required) {
        string name = JobName(id); IntPtr job = IntPtr.Zero;
        using (Mutex gate = new Mutex(false, name + "-startup")) {
            bool locked = false;
            try {
                try { locked = gate.WaitOne(10000); } catch (AbandonedMutexException) { locked = true; }
                if (!locked) throw new Exception("Worker startup is still busy.");
                job = OpenJobObject(0x000C, false, name); // QUERY | TERMINATE; never use a persisted PID.
                if (job == IntPtr.Zero) {
                    if (Marshal.GetLastWin32Error() != 2 || required) throw new Win32Exception(Marshal.GetLastWin32Error());
                } else {
                    if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
                    DateTime deadline = DateTime.UtcNow.AddSeconds(5);
                    while (true) {
                        Accounting state;
                        if (!QueryInformationJobObject(job, 1, out state, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
                        if (state.ActiveProcesses == 0) break;
                        if (DateTime.UtcNow >= deadline) throw new Exception("Worker children did not stop.");
                        Thread.Sleep(10);
                    }
                }
                Console.WriteLine("{\"id\":\"" + Guid.Parse(id).ToString() + "\",\"stopped\":true}"); return 0;
            } finally { if (job != IntPtr.Zero) CloseHandle(job); if (locked) gate.ReleaseMutex(); }
        }
    }
    private static int Main(string[] args) {
        if (args.Length >= 2 && args[0] == "--stop-job") {
            try { return StopJob(args[1], args.Length > 2 && args[2] == "--require-existing"); }
            catch (Exception error) { Console.Error.WriteLine("Worker reconciliation failed: " + error.Message); return 70; }
        }
        if (args.Length < 7 || args[0] != "--job" || args[2] != "--owner" || args[4] != "--birth") return 64;
        IntPtr job = IntPtr.Zero; ProcessInfo process = new ProcessInfo();
        Mutex startupGate = null; bool startupLocked = false;
        try {
            string name = JobName(args[1]); startupGate = new Mutex(false, name + "-startup");
            try { startupLocked = startupGate.WaitOne(10000); } catch (AbandonedMutexException) { startupLocked = true; }
            if (!startupLocked) throw new Exception("Worker startup gate timed out.");
            using (Process owner = Process.GetProcessById(Int32.Parse(args[3], CultureInfo.InvariantCulture))) {
                double birth = (owner.StartTime.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                if (owner.HasExited || Math.Abs(birth - Double.Parse(args[5], CultureInfo.InvariantCulture)) > 2000) throw new Exception("Worker owner is no longer the original host.");
            }
            job = CreateJobObject(IntPtr.Zero, name);
            if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (Marshal.GetLastWin32Error() == 183) throw new Exception("Worker job already exists.");
            ExtendedLimits limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw new Win32Exception(Marshal.GetLastWin32Error());
            StartupInfo startup = new StartupInfo(); startup.Size = (uint)Marshal.SizeOf(typeof(StartupInfo)); startup.Flags = 0x100;
            startup.Input = GetStdHandle(-10); startup.Output = GetStdHandle(-11); startup.Error = GetStdHandle(-12);
            foreach (IntPtr handle in new IntPtr[] {startup.Input, startup.Output, startup.Error}) {
                if (handle == IntPtr.Zero || handle == new IntPtr(-1) || !SetHandleInformation(handle, 1, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            StringBuilder command = new StringBuilder();
            for (int i = 6; i < args.Length; i++) { if (command.Length > 0) command.Append(' '); command.Append(Quote(args[i])); }
            // CREATE_SUSPENDED prevents the worker from starting descendants before containment.
            if (!CreateProcess(args[6], command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, null, ref startup, out process)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!AssignProcessToJobObject(job, process.Process)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (ResumeThread(process.Thread) == UInt32.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
            startupGate.ReleaseMutex(); startupLocked = false;
            if (WaitForSingleObject(process.Process, UInt32.MaxValue) == UInt32.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint exitCode;
            if (!GetExitCodeProcess(process.Process, out exitCode)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!TerminateJobObject(job, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
            DateTime deadline = DateTime.UtcNow.AddSeconds(5);
            while (true) {
                Accounting accounting;
                if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
                if (accounting.ActiveProcesses == 0) break;
                if (DateTime.UtcNow >= deadline) throw new Exception("Job children did not terminate.");
                Thread.Sleep(10);
            }
            return unchecked((int)exitCode);
        } catch (Exception error) {
            Console.Error.WriteLine("Worker containment failed: " + error.Message);
            if (process.Process != IntPtr.Zero) TerminateProcess(process.Process, 70);
            return 70;
        } finally {
            if (startupLocked) startupGate.ReleaseMutex();
            if (startupGate != null) startupGate.Dispose();
            if (job != IntPtr.Zero) CloseHandle(job);
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
        }
    }
}
