"""Opt-in production-mode AppContainer probe. Set PAPEREDITER_TEST_LPAC=1 for the experimental LPAC mode."""
import ctypes
import json
import os
from pathlib import Path
import shutil
import socket
import sys
import subprocess
import tempfile
import time
import unittest
import uuid

import replica_sandbox as sandbox


PROBE = r"""
import json
from pathlib import Path
import socket
import sys
import time
data, private, code = map(Path, sys.argv[1:4])
private_port = int(sys.argv[4])
result = {}
try:
    private.read_bytes()
    result["private_read_denied"] = False
except PermissionError:
    result["private_read_denied"] = True
try:
    private.write_bytes(b"changed")
    result["private_write_denied"] = False
except PermissionError:
    result["private_write_denied"] = True
try:
    (code / "unauthorized.txt").write_text("changed")
    result["code_write_denied"] = False
except PermissionError:
    result["code_write_denied"] = True
try:
    with socket.create_connection(("127.0.0.1", private_port), timeout=2):
        result["outbound_loopback_denied"] = False
except OSError:
    result["outbound_loopback_denied"] = True
(data / "result.json").write_text(json.dumps(result))
deadline = time.monotonic() + 20
while not (data / "share.bin").exists() and time.monotonic() < deadline:
    time.sleep(.05)
try:
    s = socket.fromshare((data / "share.bin").read_bytes())
    s.settimeout(10)
    with s:
        conn, _ = s.accept()
        with conn:
            conn.sendall(b"sandbox-ok")
    result["delegated_listener_ok"] = True
except OSError as exc:
    result["delegated_listener_ok"] = False
    result["error"] = repr(exc)
(data / "result.json").write_text(json.dumps(result))
"""


def stage_python(target):
    base = Path(sys.base_prefix)
    target.mkdir()
    for p in [base/"python.exe", *base.glob("*.dll")]:
        shutil.copy2(p, target/p.name)
    shutil.copytree(base/"Lib", target/"Lib", ignore=shutil.ignore_patterns("site-packages", "__pycache__", "test", "tests", "idlelib", "tkinter", "turtledemo"))
    shutil.copytree(base/"DLLs", target/"DLLs")


@unittest.skipUnless(os.name == "nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE") == "1", "Opt-in Windows sandbox probe")
class SandboxTests(unittest.TestCase):
    def test_private_files_and_outbound_loopback(self):
        name = "PaperEditer.Probe." + uuid.uuid4().hex
        sid, sid_string = sandbox.profile(name)
        try:
            with tempfile.TemporaryDirectory(prefix="pe-sandbox-probe-") as tmp:
                root = Path(tmp)
                code, data = root/"code", root/"runtime"
                stage_python(code)
                data.mkdir()
                private = root/"private.txt"
                private.write_bytes(b"private")
                (code/"probe.py").write_text(PROBE)
                subprocess.run(["icacls", str(root), "/grant:r", "*" + sid_string + ":RX"], check=True, capture_output=True)
                sandbox.grant(code, sid_string, False)
                sandbox.grant(data, sid_string, True)
                with socket.socket() as listener, socket.socket() as management:
                    for s in (listener, management):
                        s.bind(("127.0.0.1", 0))
                        s.listen(4)
                    env = {"SystemRoot": os.environ["SystemRoot"], "WINDIR": os.environ["SystemRoot"],
                           "PATH": str(code), "TEMP": str(data), "TMP": str(data),
                           "USERPROFILE": str(data), "LOCALAPPDATA": str(data), "APPDATA": str(data)}
                    process = sandbox.launch([code/"python.exe", "-I", "-S", code/"probe.py", data, private, code,
                                              str(management.getsockname()[1])], env, code, sid, lpac=os.environ.get("PAPEREDITER_TEST_LPAC") == "1")
                    try:
                        path = data/"result.json"
                        deadline = time.monotonic() + 20
                        while not path.exists() and time.monotonic() < deadline:
                            if process.poll() is not None:
                                self.fail("Sandbox child exited: " + str(process.poll()))
                            time.sleep(.1)
                        self.assertTrue(path.exists(), "Sandbox child did not return a result")
                        result = json.loads(path.read_text())
                        self.assertTrue(all(result.values()), result)
                        (data/"share.bin").write_bytes(listener.share(process.pid))
                        with socket.create_connection(listener.getsockname(), timeout=10) as conn:
                            conn.settimeout(15)
                            self.assertEqual(conn.recv(64), b"sandbox-ok")
                        deadline = time.monotonic() + 5
                        while process.poll() is None and time.monotonic() < deadline:
                            time.sleep(.1)
                        result = json.loads(path.read_text())
                        self.assertTrue(result["delegated_listener_ok"], result)
                        self.assertEqual(private.read_bytes(), b"private")
                    finally:
                        process.close()
        finally:
            sandbox.advapi.FreeSid(sid)
            sandbox.userenv.DeleteAppContainerProfile(name)


if __name__ == "__main__":
    unittest.main()
