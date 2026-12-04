"""Windows AppContainer process boundary for the public collaboration runtime.

No network capability or outgoing loopback exemption is granted. The host
may delegate exactly its already-bound listener using WSADuplicateSocket.
The process is placed in a kill-on-close job before it executes.
"""
import ctypes as C
from ctypes import wintypes as W
import os
from pathlib import Path
import subprocess

if os.name == "nt":
    kernel = C.WinDLL("kernel32", use_last_error=True)
    userenv = C.WinDLL("userenv", use_last_error=True)
    advapi = C.WinDLL("advapi32", use_last_error=True)


def _check(value):
    if not value:
        raise C.WinError(C.get_last_error())
    return value


class STARTUPINFO(C.Structure):
    _fields_ = [("cb", W.DWORD), ("lpReserved", W.LPWSTR), ("lpDesktop", W.LPWSTR),
                ("lpTitle", W.LPWSTR), ("dwX", W.DWORD), ("dwY", W.DWORD),
                ("dwXSize", W.DWORD), ("dwYSize", W.DWORD), ("dwXCountChars", W.DWORD),
                ("dwYCountChars", W.DWORD), ("dwFillAttribute", W.DWORD), ("dwFlags", W.DWORD),
                ("wShowWindow", W.WORD), ("cbReserved2", W.WORD), ("lpReserved2", C.c_void_p),
                ("hStdInput", W.HANDLE), ("hStdOutput", W.HANDLE), ("hStdError", W.HANDLE)]


class STARTUPINFOEX(C.Structure):
    _fields_ = [("StartupInfo", STARTUPINFO), ("lpAttributeList", C.c_void_p)]


class PROCESS_INFORMATION(C.Structure):
    _fields_ = [("hProcess", W.HANDLE), ("hThread", W.HANDLE), ("dwProcessId", W.DWORD), ("dwThreadId", W.DWORD)]


class SECURITY_CAPABILITIES(C.Structure):
    _fields_ = [("AppContainerSid", C.c_void_p), ("Capabilities", C.c_void_p),
                ("CapabilityCount", W.DWORD), ("Reserved", W.DWORD)]


class BASIC_LIMIT(C.Structure):
    _fields_ = [("PerProcessUserTimeLimit", C.c_longlong), ("PerJobUserTimeLimit", C.c_longlong),
                ("LimitFlags", W.DWORD), ("MinimumWorkingSetSize", C.c_size_t),
                ("MaximumWorkingSetSize", C.c_size_t), ("ActiveProcessLimit", W.DWORD),
                ("Affinity", C.c_size_t), ("PriorityClass", W.DWORD), ("SchedulingClass", W.DWORD)]


class IO_COUNTERS(C.Structure):
    _fields_ = [(key, C.c_ulonglong) for key in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class EXTENDED_LIMIT(C.Structure):
    _fields_ = [("BasicLimitInformation", BASIC_LIMIT), ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", C.c_size_t), ("JobMemoryLimit", C.c_size_t),
                ("PeakProcessMemoryUsed", C.c_size_t), ("PeakJobMemoryUsed", C.c_size_t)]


def _configure():
    if os.name != "nt":
        raise RuntimeError("Windows AppContainer is required")
    signatures = [
        (userenv, "CreateAppContainerProfile", C.c_long, [W.LPCWSTR, W.LPCWSTR, W.LPCWSTR, C.c_void_p, W.DWORD, C.POINTER(C.c_void_p)]),
        (userenv, "DeriveAppContainerSidFromAppContainerName", C.c_long, [W.LPCWSTR, C.POINTER(C.c_void_p)]),
        (userenv, "DeleteAppContainerProfile", C.c_long, [W.LPCWSTR]),
        (advapi, "ConvertSidToStringSidW", W.BOOL, [C.c_void_p, C.POINTER(W.LPWSTR)]),
        (advapi, "FreeSid", C.c_void_p, [C.c_void_p]),
        (advapi, "OpenProcessToken", W.BOOL, [W.HANDLE, W.DWORD, C.POINTER(W.HANDLE)]),
        (advapi, "GetTokenInformation", W.BOOL, [W.HANDLE, C.c_int, C.c_void_p, W.DWORD, C.POINTER(W.DWORD)]),
        (advapi, "EqualSid", W.BOOL, [C.c_void_p, C.c_void_p]),
        (kernel, "LocalFree", C.c_void_p, [C.c_void_p]),
        (kernel, "CloseHandle", W.BOOL, [W.HANDLE]),
        (kernel, "InitializeProcThreadAttributeList", W.BOOL, [C.c_void_p, W.DWORD, W.DWORD, C.POINTER(C.c_size_t)]),
        (kernel, "UpdateProcThreadAttribute", W.BOOL, [C.c_void_p, W.DWORD, C.c_size_t, C.c_void_p, C.c_size_t, C.c_void_p, C.c_void_p]),
        (kernel, "DeleteProcThreadAttributeList", None, [C.c_void_p]),
        (kernel, "CreateProcessW", W.BOOL, [W.LPCWSTR, W.LPWSTR, C.c_void_p, C.c_void_p, W.BOOL, W.DWORD, C.c_void_p, W.LPCWSTR, C.c_void_p, C.POINTER(PROCESS_INFORMATION)]),
        (kernel, "CreateJobObjectW", W.HANDLE, [C.c_void_p, W.LPCWSTR]),
        (kernel, "SetInformationJobObject", W.BOOL, [W.HANDLE, C.c_int, C.c_void_p, W.DWORD]),
        (kernel, "AssignProcessToJobObject", W.BOOL, [W.HANDLE, W.HANDLE]),
        (kernel, "ResumeThread", W.DWORD, [W.HANDLE]),
        (kernel, "TerminateProcess", W.BOOL, [W.HANDLE, W.UINT]),
        (kernel, "WaitForSingleObject", W.DWORD, [W.HANDLE, W.DWORD]),
        (kernel, "GetExitCodeProcess", W.BOOL, [W.HANDLE, C.POINTER(W.DWORD)]),
    ]
    for dll, name, restype, argtypes in signatures:
        fn = getattr(dll, name)
        fn.restype, fn.argtypes = restype, argtypes


def profile(name):
    _configure()
    sid = C.c_void_p()
    result = userenv.CreateAppContainerProfile(name, name, "PaperEditer public replica", None, 0, C.byref(sid))
    if result != 0:
        if result & 0xffffffff != 0x800700b7:
            raise OSError("CreateAppContainerProfile failed: 0x%08x" % (result & 0xffffffff))
        result = userenv.DeriveAppContainerSidFromAppContainerName(name, C.byref(sid))
        if result != 0:
            raise OSError("DeriveAppContainerSidFromAppContainerName failed")
    string = W.LPWSTR()
    try:
        _check(advapi.ConvertSidToStringSidW(sid, C.byref(string)))
        return sid, string.value
    finally:
        if string:
            kernel.LocalFree(C.cast(string, C.c_void_p))


def grant(directory, sid_string, writable):
    directory = Path(directory).resolve()
    if not directory.is_dir() or directory.is_symlink():
        raise ValueError("Sandbox ACL target must be a dedicated directory")
    flags = "(OI)(CI)M" if writable else "(OI)(CI)RX"
    subprocess.run(["icacls", str(directory), "/grant:r", "*" + sid_string + ":" + flags],
                   check=True, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    if writable:
        subprocess.run(["icacls", str(directory), "/setintegritylevel", "(OI)(CI)L"],
                       check=True, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)


class Process:
    def __init__(self, pi, job):
        self.pid, self.handle, self.job = pi.dwProcessId, pi.hProcess, job

    def poll(self):
        if kernel.WaitForSingleObject(self.handle, 0) == 258:
            return None
        code = W.DWORD()
        _check(kernel.GetExitCodeProcess(self.handle, C.byref(code)))
        return code.value

    def close(self):
        if self.job:
            kernel.CloseHandle(self.job)
            self.job = None
        if self.handle:
            kernel.WaitForSingleObject(self.handle, 5000)
            kernel.CloseHandle(self.handle)
            self.handle = None


def verify_token(process, sid):
    token = W.HANDLE()
    _check(advapi.OpenProcessToken(process, 0x0008, C.byref(token)))
    try:
        is_container, size = W.DWORD(), W.DWORD()
        _check(advapi.GetTokenInformation(token, 29, C.byref(is_container), C.sizeof(is_container), C.byref(size)))
        if not is_container.value:
            raise RuntimeError("Public worker is not AppContainer-restricted")
        advapi.GetTokenInformation(token, 31, None, 0, C.byref(size))
        buffer = C.create_string_buffer(size.value)
        _check(advapi.GetTokenInformation(token, 31, buffer, size, C.byref(size)))
        if not advapi.EqualSid(C.cast(buffer, C.POINTER(C.c_void_p))[0], sid):
            raise RuntimeError("Public worker has wrong AppContainer SID")
    finally:
        kernel.CloseHandle(token)


def launch(command, env, cwd, sid, *, lpac=True):
    _configure()
    # Never inherit arbitrary handles or the host environment.
    env_block = C.create_unicode_buffer("\0".join(k + "=" + v for k, v in sorted(env.items(), key=lambda item:item[0].upper())) + "\0\0")
    size = C.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, 2 if lpac else 1, 0, C.byref(size))
    buffer = C.create_string_buffer(size.value)
    _check(kernel.InitializeProcThreadAttributeList(buffer, 2 if lpac else 1, 0, C.byref(size)))
    info = STARTUPINFOEX()
    info.StartupInfo.cb = C.sizeof(info)
    info.lpAttributeList = C.cast(buffer, C.c_void_p)
    caps = SECURITY_CAPABILITIES(sid, None, 0, 0)
    opt_out = W.DWORD(1)  # LPAC: opt out of ALL APPLICATION PACKAGES grants.
    pi = PROCESS_INFORMATION()
    job = None
    try:
        _check(kernel.UpdateProcThreadAttribute(buffer, 0, 0x00020009, C.byref(caps), C.sizeof(caps), None, None))
        if lpac:
            _check(kernel.UpdateProcThreadAttribute(buffer, 0, 0x0002000f, C.byref(opt_out), C.sizeof(opt_out), None, None))
        cmdline = C.create_unicode_buffer(subprocess.list2cmdline([str(s) for s in command]))
        flags = 0x00080000 | 0x00000400 | 0x08000000 | 0x00000004
        _check(kernel.CreateProcessW(str(command[0]), cmdline, None, None, False, flags,
                                     env_block, str(cwd), C.byref(info), C.byref(pi)))
        verify_token(pi.hProcess, sid)
        job = _check(kernel.CreateJobObjectW(None, None))
        limits = EXTENDED_LIMIT()
        limits.BasicLimitInformation.LimitFlags = 0x2000 | 0x8
        limits.BasicLimitInformation.ActiveProcessLimit = 32
        _check(kernel.SetInformationJobObject(job, 9, C.byref(limits), C.sizeof(limits)))
        _check(kernel.AssignProcessToJobObject(job, pi.hProcess))
        if kernel.ResumeThread(pi.hThread) == 0xffffffff:
            raise C.WinError(C.get_last_error())
        return Process(pi, job)
    except BaseException:
        if pi.hProcess:
            kernel.TerminateProcess(pi.hProcess, 1)
            kernel.CloseHandle(pi.hProcess)
        if job:
            kernel.CloseHandle(job)
        raise
    finally:
        if pi.hThread:
            kernel.CloseHandle(pi.hThread)
        kernel.DeleteProcThreadAttributeList(buffer)
