"""Isolated end-to-end service startup, reuse, browser API and forced-stop smoke test."""
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import local_runtime as rt


ROOT = Path(__file__).resolve().parent


def main():
    release = os.environ.get("PAPEREDITER_RELEASE_DIR")
    release = Path(release).resolve() if release else None
    source = [sys.executable, str(ROOT / "local_runtime.py"), "--background"]
    launcher = [str(release / "PaperEditer.exe"), "--background"] if release else source
    with tempfile.TemporaryDirectory(prefix="paperedit-smoke-") as temp:
        profile = Path(temp) / "profile"
        env = {k: v for k, v in os.environ.items() if not k.startswith("PAPEREDITER_") and k not in ("PYTHONHOME", "PYTHONPATH")}
        env["PAPEREDITER_USER_DIR"] = str(profile)
        env["PAPEREDITER_PORT"] = "0"
        with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(profile)}):
            doc = Path(temp) / "sample" / "main.tex"

            def run(command):
                result = subprocess.run(command, env=env, cwd=temp, capture_output=True, timeout=120)
                assert result.returncode == 0, (command, result.returncode, result.stderr)
                return result.stdout

            def request(endpoint,payload=None):
                record = rt.discover()
                assert record, "No verified running service"
                data=None if payload is None else json.dumps(payload).encode("utf-8")
                req=urllib.request.Request(record["url"]+endpoint,data=data,headers={"Content-Type":"application/json"} if data is not None else {})
                with urllib.request.urlopen(req, timeout=15) as response:
                    return response.read()

            def stop_and_wait(record):
                if os.name != "nt":
                    return rt.stop()
                import ctypes
                kernel=ctypes.WinDLL("kernel32",use_last_error=True)
                kernel.OpenProcess.argtypes=[ctypes.c_uint,ctypes.c_int,ctypes.c_uint]
                kernel.OpenProcess.restype=ctypes.c_void_p
                kernel.WaitForSingleObject.argtypes=[ctypes.c_void_p,ctypes.c_uint]
                kernel.WaitForSingleObject.restype=ctypes.c_uint
                kernel.CloseHandle.argtypes=[ctypes.c_void_p]
                handle=kernel.OpenProcess(0x00100000,False,record["pid"])
                if not handle:
                    raise ctypes.WinError(ctypes.get_last_error())
                try:
                    stopped=rt.stop()
                    assert kernel.WaitForSingleObject(handle,20000)==0,"Test service did not exit"
                    return stopped
                finally:
                    kernel.CloseHandle(handle)

            try:
                run(launcher)
                first = rt.discover()
                assert first and first["buildType"] == ("release" if release else "source"), first
                if os.name == "nt":
                    import _winapi
                    import ctypes
                    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                    handle = _winapi.OpenProcess(0x1000, False, first["pid"])
                    try:
                        in_job = ctypes.c_int()
                        if not kernel.IsProcessInJob(ctypes.c_void_p(handle), None, ctypes.byref(in_job)):
                            raise ctypes.WinError(ctypes.get_last_error())
                        assert not in_job.value, "Service is attached to a Windows job"
                    finally:
                        _winapi.CloseHandle(handle)
                    names = subprocess.check_output(["tasklist", "/FI", "PID eq " + str(first["pid"]), "/FO", "CSV", "/NH"]).decode("utf-8", "replace")
                    assert "PaperEditer.exe" in names, names
                # Multiple launches (including source -> release and vice versa) must reuse the same PID.
                run(launcher)
                run(source)
                assert rt.discover()["pid"] == first["pid"]
                created=json.loads(request("/api/workspaces/new",{"path":str(doc),"browser":True}))
                assert doc.exists()
                endpoint="/api/state?doc="+created["id"]
                assert json.loads(request(endpoint))["workspace"]["id"] == created["id"]
                assert b"PaperEditer" in request("/")
                assert len(request("/workbench.js")) > 10000
                if release:
                    for path in ("/vendor/katex/dist/katex.min.js", "/vendor/mathlive/mathlive.min.js", "/vendor/marked/lib/marked.umd.js", "/vendor/dompurify/dist/purify.min.js", "/vendor/diff/dist/diff.min.js"):
                        assert len(request(path)) > 1000, path
                with ThreadPoolExecutor(max_workers=3) as pool:
                    for result in pool.map(lambda _:json.loads(request(endpoint)),range(3)):
                        assert result["workspace"]["id"]==created["id"]
                if release:
                    assert not (release/"paperedit.exe").exists()
                    run([str(release/"PaperEditer-LaTeX-Worker.exe"),"--help"])
                # Simulate Task Manager End Task without a graceful cleanup.
                os.kill(first["pid"], signal.SIGTERM if os.name == "nt" else signal.SIGKILL)
                for _ in range(100):
                    if rt.discover() is None:
                        break
                    time.sleep(.1)
                assert rt.discover() is None
                assert rt.runtime_path().is_file(), "Expected stale runtime file"
                assert doc.exists()
                run(source)
                second = rt.discover()
                assert second and second["buildType"] == "source" and second["instance"] != first["instance"]
                assert json.loads(request(endpoint))["workspace"]["id"] == created["id"]
                if release:
                    run(launcher)
                    assert rt.discover()["pid"] == second["pid"]
                assert stop_and_wait(second)
                assert rt.discover() is None and not rt.runtime_path().exists()
                cli = [str(release / "petex.exe")] if release else [sys.executable, str(ROOT / "petex.py")]
                output = run(cli)
                third = rt.discover()
                assert third and third["buildType"] == first["buildType"] and third["url"].encode() in output
                assert stop_and_wait(third)
                print("PASS: named service, reuse, document creation, concurrent browser reads, force stop, restart, CLI launch, graceful exit", flush=True)
            finally:
                if record:=rt.discover():
                    stop_and_wait(record)


if __name__ == "__main__":
    main()
