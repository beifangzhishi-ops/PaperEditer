import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

import local_runtime as rt
import server


class RuntimeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt" and os.getenv("PAPEREDITER_TEST_DESKTOP") == "1",
                         "Requires an interactive Explorer desktop")
    def test_desktop_service_and_observer_are_outside_jobs(self):
        import ctypes
        import _winapi
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        launcher = [sys.executable, str(rt.ROOT / "local_runtime.py"), "--background", "--desktop"]
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "PAPEREDITER_USER_DIR": str(Path(temp) / "桌面 test"), "PAPEREDITER_PORT": "0"
        }):
            try:
                subprocess.run(launcher, check=True, timeout=160)
                record = rt.discover()
                self.assertIsNotNone(record)
                path = rt.user_dir() / "logs" / "lifecycle.log"
                rows = [json.loads(line) for line in path.read_text().splitlines()]
                observer = next(row["observer"] for row in rows if row["event"] == "observing")
                for pid in (record["pid"], observer):
                    handle = _winapi.OpenProcess(0x1000, False, pid)
                    try:
                        in_job = ctypes.c_int()
                        self.assertTrue(kernel.IsProcessInJob(ctypes.c_void_p(handle), None,
                                                               ctypes.byref(in_job)))
                        self.assertFalse(in_job.value)
                    finally:
                        _winapi.CloseHandle(handle)
                self.assertEqual(rt.launch_from_desktop(), record["url"])
                self.assertEqual(rt.discover()["pid"], record["pid"])
                self.assertTrue(rt.stop())
                for _ in range(100):
                    if '"event": "exit"' in path.read_text():
                        break
                    time.sleep(.05)
                self.assertIn('"event": "exit"', path.read_text())
            finally:
                rt.stop()

    @unittest.skipUnless(os.name == "nt", "Windows job policy")
    def test_host_can_deny_breakaway(self):
        denied = PermissionError(13, "Access denied", None, 5)
        with patch.object(subprocess, "Popen") as spawn, patch.object(rt, "lifecycle") as log:
            child = spawn.return_value
            spawn.side_effect = [denied, child]
            self.assertIs(rt._start_background_process(["test"]), child)
            self.assertEqual(spawn.call_args.kwargs["creationflags"], subprocess.CREATE_NO_WINDOW)
            log.assert_called_once_with("job_breakaway_denied", child.pid, parent=os.getpid())

    @unittest.skipUnless(os.name == "nt", "Windows source observer")
    def test_service_exit_diagnostics(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "PAPEREDITER_USER_DIR": temp, "PAPEREDITER_PORT": "0"
        }):
            path = Path(temp) / "logs" / "lifecycle.log"
            launcher = [sys.executable, str(rt.ROOT / "local_runtime.py"), "--background"]

            def wait_for(pid, event):
                for _ in range(100):
                    rows = [json.loads(line) for line in path.read_text().splitlines()]
                    for row in rows:
                        if row["pid"] == pid and row["event"] == event:
                            return row
                    time.sleep(.05)
                self.fail((pid, event, rows))

            try:
                # Only the launcher holds the job handle. Its exit kills any attached
                # children, so both the HTTP probe and the observer must survive it.
                host = """
from export_process import k, c, checked, ExtendedLimits
import local_runtime
job = checked(k.CreateJobObjectW(None, None))
limits = ExtendedLimits()
limits.BasicLimitInformation.LimitFlags = 0x2000 | 0x0800  # KILL_ON_JOB_CLOSE | BREAKAWAY_OK
checked(k.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits)))
checked(k.AssignProcessToJobObject(job, -1))  # current process
local_runtime.launch(background=True)
"""
                subprocess.run([sys.executable, "-c", host], cwd=rt.ROOT, check=True, timeout=90)
                pid = rt.discover()["pid"]
                wait_for(pid, "observing")
                os.kill(pid, signal.SIGTERM)
                self.assertNotEqual(wait_for(pid, "exit")["code"], "0x00000000")
                self.assertNotIn("finalizing", path.read_text())
                subprocess.run(launcher, check=True, timeout=90)
                pid = rt.discover()["pid"]
                self.assertTrue(rt.stop())
                self.assertEqual(wait_for(pid, "exit")["code"], "0x00000000")
                self.assertTrue(wait_for(pid, "returned")["stopping"])
                wait_for(pid, "finalizing")
            finally:
                rt.stop()

    @unittest.skipUnless(os.name == 'nt', 'Windows ACL')
    def test_private_profile_acl(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = root / 'existing'
            old.mkdir()
            new = root / 'new'
            powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
            env = dict(os.environ, ACL_TEST_OLD=str(old), ACL_TEST_NEW=str(new))
            def run(script):
                result = subprocess.run([str(powershell), '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; " + script], env=env, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr.decode('utf-8', 'replace'))
            run(r'''
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)', [Security.AccessControl.AccessControlSections]::Access)
[IO.Directory]::SetAccessControl($env:ACL_TEST_OLD,$acl)
''')
            (old / 'settings.json').write_bytes(b'{"synthetic":true}')
            # PowerShell 7 can pass an incompatible module search path to Windows PowerShell.
            with patch.dict(os.environ, {'PSModulePath': str(root / 'unavailable-modules')}):
                rt.prepare_profile(old)
                rt.prepare_profile(new)
                (new / 'settings.json').write_bytes(b'{"synthetic":true}')
                rt.prepare_profile(old)
                rt.prepare_profile(new)
            run(r'''
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$expected = @($sid,'S-1-5-18','S-1-5-32-544') | Sort-Object
foreach ($directory in @($env:ACL_TEST_OLD,$env:ACL_TEST_NEW)) {
    foreach ($path in @($directory,(Join-Path $directory 'settings.json'))) {
        $acl = if ($path -eq $directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
        $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        $actual = @($rules | ForEach-Object {$_.IdentityReference.Value} | Sort-Object)
        if (Compare-Object $expected $actual) { throw 'Unexpected ACL principal' }
        if (@($rules | Where-Object {$_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl'}).Count) { throw 'Unexpected access rule' }
        if ($path -eq $directory -and -not $acl.AreAccessRulesProtected) { throw 'Profile must be private' }
        if ($path -ne $directory -and @($rules | Where-Object {-not $_.IsInherited}).Count) { throw 'Child must inherit profile permissions' }
    }
}
''')
            self.assertEqual((old / 'settings.json').read_bytes(), b'{"synthetic":true}')
            self.assertEqual((new / 'settings.json').read_bytes(), b'{"synthetic":true}')

    def test_ports(self):
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            port = occupied.getsockname()[1]
            if port == 65535:
                self.skipTest("Port boundary")
            make = lambda address: server.WorkbenchServer(address, server.Handler)
            with rt.bind_server(make, {"service": {"preferredPort": port}}) as http:
                self.assertNotEqual(http.server_address[1], port)
            with self.assertRaises(OSError):
                rt.bind_server(make, {"service": {"preferredPort": port, "portMode": "fixed"}})
        with rt.bind_server(make, {"service": {"preferredPort": 8191, "lastPort": port}}) as http:
            self.assertEqual(http.server_address[1], port)
        for value in (0, 65536, True, "8191"):
            with self.assertRaises(ValueError):
                rt.validate_port_settings({"portMode": "auto", "preferredPort": value})
        with rt.bind_server(make, {'service':{'lanEnabled':True}},override=0) as http:
            self.assertEqual(http.server_address[0],'127.0.0.1')
        self.assertNotIn('lanEnabled',rt.service_settings({'service':{'lanEnabled':True}}))

    def test_discovery_and_admin(self):
        with tempfile.TemporaryDirectory() as temp:
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": temp}):
                with server.WorkbenchServer(("127.0.0.1", 0), server.Handler) as http:
                    record = {"port": http.server_address[1], "token": "a" * 64, "instance": "test"}
                    rt.write_json(rt.runtime_path(), record)
                    with patch.object(server, "RUNTIME", record), patch.object(server, "CONFIG", Path(temp) / "settings.json"):
                        thread = threading.Thread(target=http.serve_forever, daemon=True)
                        thread.start()
                        try:
                            url = rt.discover()["url"]
                            with urllib.request.urlopen(url + "/api/settings/service") as response:
                                self.assertEqual(json.load(response)['listenAddress'],'127.0.0.1')
                            with socket.socket() as probe:
                                probe.bind(('127.0.0.1',0));port=probe.getsockname()[1]
                            payload=json.dumps({'portMode':'fixed','preferredPort':port}).encode()
                            with self.assertRaises(urllib.error.HTTPError) as result:
                                urllib.request.urlopen(urllib.request.Request(url+'/api/settings/service',headers={'Content-Type':'application/json','Origin':'https://unrelated.example.test'},data=payload))
                            self.assertEqual(result.exception.code,403)
                            req = urllib.request.Request(url + "/api/settings/service", headers={"Host":"management.example.test:4192","Origin":"https://management.example.test:4192","Content-Type": "application/json"}, data=payload)
                            with urllib.request.urlopen(req) as response:
                                self.assertEqual(json.load(response)["service"]["preferredPort"], port)
                            req=urllib.request.Request(url+'/api/settings/stop',headers={'Host':'management.example.test:4192','Origin':'https://management.example.test:4192','Content-Type':'application/json'},data=b'{}')
                            rt.write_json(rt.runtime_path(), dict(record, token="b" * 64))
                            self.assertIsNone(rt.discover())
                            with patch.object(server,'STOPPING',False):
                                with urllib.request.urlopen(req) as response:self.assertTrue(json.load(response)['ok'])
                        finally:
                            http.shutdown()
                            thread.join()


if __name__ == "__main__":
    unittest.main()
