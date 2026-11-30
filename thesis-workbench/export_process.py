"""Own the entire export process tree, including compiler descendants."""
import os
import signal
import subprocess

if os.name=='nt':
    import ctypes as c
    from ctypes import wintypes as w
    class BasicLimits(c.Structure):
        _fields_=[('PerProcessUserTimeLimit',c.c_longlong),('PerJobUserTimeLimit',c.c_longlong),
                  ('LimitFlags',w.DWORD),('MinimumWorkingSetSize',c.c_size_t),
                  ('MaximumWorkingSetSize',c.c_size_t),('ActiveProcessLimit',w.DWORD),
                  ('Affinity',c.c_size_t),('PriorityClass',w.DWORD),('SchedulingClass',w.DWORD)]
    class IOCounters(c.Structure):
        _fields_=[(n,c.c_ulonglong) for n in ('ReadOperationCount','WriteOperationCount','OtherOperationCount','ReadTransferCount','WriteTransferCount','OtherTransferCount')]
    class ExtendedLimits(c.Structure):
        _fields_=[('BasicLimitInformation',BasicLimits),('IoInfo',IOCounters),
                  ('ProcessMemoryLimit',c.c_size_t),('JobMemoryLimit',c.c_size_t),
                  ('PeakProcessMemoryUsed',c.c_size_t),('PeakJobMemoryUsed',c.c_size_t)]
    k=c.WinDLL('kernel32',use_last_error=True)
    k.CreateJobObjectW.argtypes=[c.c_void_p,w.LPCWSTR];k.CreateJobObjectW.restype=w.HANDLE
    k.SetInformationJobObject.argtypes=[w.HANDLE,c.c_int,c.c_void_p,w.DWORD];k.SetInformationJobObject.restype=w.BOOL
    k.AssignProcessToJobObject.argtypes=[w.HANDLE,w.HANDLE];k.AssignProcessToJobObject.restype=w.BOOL
    k.TerminateJobObject.argtypes=[w.HANDLE,w.UINT];k.TerminateJobObject.restype=w.BOOL
    k.CloseHandle.argtypes=[w.HANDLE];k.CloseHandle.restype=w.BOOL
    def checked(value):
        if not value:raise c.WinError(c.get_last_error())
        return value

class ProcessTree:
    def __init__(self,command,**kwargs):
        self.handle=None
        if os.name=='nt':
            self.handle=checked(k.CreateJobObjectW(None,None))
            try:
                limits=ExtendedLimits()
                limits.BasicLimitInformation.LimitFlags=0x2000 # KILL_ON_JOB_CLOSE
                checked(k.SetInformationJobObject(self.handle,9,c.byref(limits),c.sizeof(limits)))
                self.proc=subprocess.Popen(command,creationflags=subprocess.CREATE_NO_WINDOW|subprocess.BELOW_NORMAL_PRIORITY_CLASS,**kwargs)
                try:checked(k.AssignProcessToJobObject(self.handle,w.HANDLE(int(self.proc._handle))))
                except OSError:
                    # Fail closed rather than run a provider without tree ownership.
                    subprocess.run(['taskkill','/PID',str(self.proc.pid),'/T','/F'],capture_output=True,creationflags=subprocess.CREATE_NO_WINDOW)
                    self.proc.kill();self.proc.wait()
                    self.proc.stdout.close()
                    raise
            except BaseException:
                k.CloseHandle(self.handle);self.handle=None
                raise
        else:
            self.proc=subprocess.Popen(command,start_new_session=True,**kwargs)

    def terminate(self):
        if os.name=='nt':
            if self.handle:checked(k.TerminateJobObject(self.handle,1))
        else:
            try:os.killpg(self.proc.pid,signal.SIGKILL)
            except ProcessLookupError:pass

    def close(self):
        if os.name=='nt':
            if self.handle:k.CloseHandle(self.handle);self.handle=None
        else:self.terminate()
