$ErrorActionPreference = 'Stop'
try {
    $application = $env:AGY_CODEX_JOB_APPLICATION
    $commandLine = $env:AGY_CODEX_JOB_COMMAND_LINE
    $stopPath = $env:AGY_CODEX_JOB_STOP_PATH
    $hostProcessId = [int] $env:AGY_CODEX_JOB_HOST_PID
    Remove-Item Env:AGY_CODEX_JOB_APPLICATION, Env:AGY_CODEX_JOB_COMMAND_LINE, Env:AGY_CODEX_JOB_STOP_PATH, Env:AGY_CODEX_JOB_HOST_PID, Env:AGY_CODEX_JOB_SCRIPT

    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CodexExecutionJob
{
    private const uint Signaled = 0;
    private const uint WaitTimeout = 258;
    private const uint CreateSuspended = 4;
    private const uint CreateNoWindow = 0x08000000;
    private const uint StartUseStdHandles = 0x100;
    private const uint KillOnJobClose = 0x2000;
    private const int BasicAccountingInformation = 1;
    private const int ExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobAccounting
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodUserTime, ThisPeriodKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr Reserved2, StdInput, StdOutput, StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JobAccounting accounting, uint size, IntPtr returnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, IntPtr cwd, ref StartupInfo startup, out ProcessInfo child);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Check(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private static bool HasExited(IntPtr process, uint milliseconds)
    {
        uint status = WaitForSingleObject(process, milliseconds);
        Check(status == Signaled || status == WaitTimeout, "WaitForSingleObject");
        return status == Signaled;
    }

    private static uint ActiveProcesses(IntPtr job)
    {
        JobAccounting accounting;
        Check(QueryInformationJobObject(job, BasicAccountingInformation, out accounting,
            (uint) Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero), "QueryInformationJobObject");
        return accounting.ActiveProcesses;
    }

    public static void Run(string application, string commandLine, string stopPath, int hostProcessId)
    {
        IntPtr host = OpenProcess(0x100000, false, hostProcessId); // SYNCHRONIZE
        Check(host != IntPtr.Zero, "OpenProcess (parent)");
        IntPtr job = IntPtr.Zero;
        ProcessInfo child = new ProcessInfo();
        try
        {
            if (HasExited(host, 0) || File.Exists(stopPath)) return;
            job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            Check(job != IntPtr.Zero, "CreateJobObject");
            JobLimits limits = new JobLimits { LimitFlags = KillOnJobClose };
            Check(SetInformationJobObject(job, ExtendedLimitInformation, ref limits,
                (uint) Marshal.SizeOf(typeof(JobLimits))), "SetInformationJobObject");

            StartupInfo startup = new StartupInfo {
                Size = Marshal.SizeOf(typeof(StartupInfo)), Flags = StartUseStdHandles,
                StdInput = GetStdHandle(-10), StdOutput = GetStdHandle(-11), StdError = GetStdHandle(-12)
            };
            // Assign the suspended root before any app-server code can start a descendant.
            if (!CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
                CreateSuspended | CreateNoWindow, IntPtr.Zero, IntPtr.Zero, ref startup, out child))
            {
                Console.Error.WriteLine(new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess"));
                return;
            }
            if (!AssignProcessToJobObject(job, child.Process))
            {
                int error = Marshal.GetLastWin32Error();
                Check(TerminateProcess(child.Process, 1), "TerminateProcess (suspended child)");
                if (!HasExited(child.Process, 4000)) throw new TimeoutException("The suspended child did not exit.");
                Console.Error.WriteLine(new Win32Exception(error, "AssignProcessToJobObject"));
                return;
            }
            Check(ResumeThread(child.Thread) != uint.MaxValue, "ResumeThread");

            Stopwatch stopping = null;
            while (!HasExited(child.Process, 50))
            {
                if (HasExited(host, 0)) break;
                if (stopping == null && File.Exists(stopPath)) stopping = Stopwatch.StartNew();
                if (stopping != null && stopping.ElapsedMilliseconds >= 1000) break;
            }
            if (ActiveProcesses(job) > 0) Check(TerminateJobObject(job, 1), "TerminateJobObject");

            Stopwatch cleanup = Stopwatch.StartNew();
            while (ActiveProcesses(job) > 0)
            {
                if (cleanup.ElapsedMilliseconds >= 4000) throw new TimeoutException("The Codex job still has active processes.");
                Thread.Sleep(25);
            }
            uint exitCode;
            if (GetExitCodeProcess(child.Process, out exitCode) && exitCode != 0 && !File.Exists(stopPath))
                Console.Error.WriteLine("Codex app-server exit code: " + exitCode);
        }
        finally
        {
            // The last job handle also terminates the entire job if the supervisor is killed.
            if (job != IntPtr.Zero) CloseHandle(job);
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
            CloseHandle(host);
        }
    }
}
'@
    [CodexExecutionJob]::Run($application, $commandLine, $stopPath, $hostProcessId)
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.ToString())
    exit 1
}
