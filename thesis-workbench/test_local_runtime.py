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
    def test_background_controls_only_browser_and_reuses_instance(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"PAPEREDITER_USER_DIR": temp}), \
                patch.object(rt, "prepare_profile", return_value=Path(temp)), \
                patch.object(rt, "discover", return_value={"url": "http://127.0.0.1:12345"}), \
                patch.object(rt, "_start_from_desktop") as start, patch.object(rt.webbrowser, "open") as browser:
            self.assertEqual(rt.launch(background=True), "http://127.0.0.1:12345")
            browser.assert_not_called()
            self.assertEqual(rt.launch(), "http://127.0.0.1:12345")
            browser.assert_called_once_with("http://127.0.0.1:12345/")
            start.assert_not_called()

    def test_frozen_desktop_uses_gui_executable_and_profile(self):
        import packaged_main
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "SystemRoot": temp, "PAPEREDITER_PORT": "0", "PAPEREDITER_REPLICA_CONTROL": "excluded",
        }), patch.object(rt, "FROZEN", True), patch.object(sys, "executable", str(Path(temp) / "petex.exe")), \
                patch.object(subprocess, "run") as dispatch, \
                patch.object(subprocess, "list2cmdline", wraps=subprocess.list2cmdline) as encode:
            profile = Path(temp) / "桌面 test"
            rt._start_from_desktop(profile, "git")
            env = dispatch.call_args.kwargs["env"]
            self.assertEqual(Path(env["PE_DESKTOP_EXE"]), Path(temp) / "PaperEditer.exe")
            args = encode.call_args.args[0]
            self.assertEqual(args[0], "--start-service")
            self.assertNotIn("PAPEREDITER_REPLICA_CONTROL", json.loads(args[1]))
            with patch.object(sys, "argv", ["PaperEditer.exe", *args]), \
                    patch.object(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000, create=True), \
                    patch.object(subprocess, "Popen") as spawn:
                os.environ["PAPEREDITER_PORT"] = "12345"
                self.assertEqual(packaged_main.main(), 0)
                command = spawn.call_args.args[0]
                self.assertEqual(command, [env["PE_DESKTOP_EXE"], "--serve"])
                self.assertTrue(spawn.call_args.kwargs["creationflags"] & subprocess.CREATE_BREAKAWAY_FROM_JOB)
                service_env = spawn.call_args.kwargs["env"]
                self.assertEqual(service_env["PAPEREDITER_USER_DIR"], str(profile))
                self.assertEqual(service_env["PAPEREDITER_PORT"], "0")
                self.assertEqual(service_env["PYINSTALLER_RESET_ENVIRONMENT"], "1")
            with patch.object(sys, "argv", command), patch.object(rt, "run_logged_service", return_value=0) as serve:
                self.assertEqual(packaged_main.main(), 0)
                serve.assert_called_once_with()

    def test_desktop_rejects_unrelated_environment(self):
        with self.assertRaises(ValueError):
            rt.start_desktop_service(json.dumps({"PAPEREDITER_USER_DIR": "sample", "PATH": "unexpected"}))

    @unittest.skipUnless(os.name == "nt", "Windows desktop")
    def test_missing_desktop_never_starts_a_session_child(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"PAPEREDITER_USER_DIR": temp}), \
                patch.object(rt, "prepare_profile", return_value=Path(temp)), \
                patch.object(rt, "ensure_git", return_value="git"), patch.object(subprocess, "Popen") as spawn, \
                patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "powershell")):
            with self.assertRaisesRegex(RuntimeError, "Windows Explorer"):
                rt.launch(background=True)
            spawn.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows desktop and nested jobs")
    def test_background_survives_host_job_termination(self):
        import _winapi
        from export_process import k, c, checked, ExtendedLimits
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "PAPEREDITER_USER_DIR": str(Path(temp) / "桌面 test"), "PAPEREDITER_PORT": "0"
        }):
            outer = checked(k.CreateJobObjectW(None, None))
            self.addCleanup(k.CloseHandle, outer)
            inner = checked(k.CreateJobObjectW(None, None))
            self.addCleanup(k.CloseHandle, inner)
            limits = ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = 0x2000 | 0x0800  # KILL_ON_JOB_CLOSE | BREAKAWAY_OK
            checked(k.SetInformationJobObject(inner, 9, c.byref(limits), c.sizeof(limits)))
            path = rt.user_dir() / "logs" / "lifecycle.log"
            try:
                # Gate the launcher on stdin until it belongs to both private test jobs.
                with subprocess.Popen([sys.executable, "-", "--background"], cwd=rt.ROOT,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as launcher:
                    handle = c.c_void_p(int(launcher._handle))
                    checked(k.AssignProcessToJobObject(outer, handle))
                    checked(k.AssignProcessToJobObject(inner, handle))
                    output, _ = launcher.communicate("import local_runtime; local_runtime.main()", timeout=120)
                    self.assertEqual(launcher.returncode, 0)
                record = rt.discover()
                self.assertIsNotNone(record)
                self.assertEqual(output.strip(), record["url"])
                checked(k.TerminateJobObject(outer, 1))
                self.assertEqual(rt.discover()["instance"], record["instance"])
                rows = [json.loads(line) for line in path.read_text().splitlines()]
                observer = next(row["observer"] for row in rows if row["event"] == "observing")
                for pid in (record["pid"], observer):
                    handle = _winapi.OpenProcess(0x1000, False, pid)
                    try:
                        in_job = c.c_int()
                        checked(k.IsProcessInJob(c.c_void_p(handle), None, c.byref(in_job)))
                        self.assertFalse(in_job.value)
                    finally:
                        _winapi.CloseHandle(handle)
                self.assertEqual(rt.launch(background=True), record["url"])
                self.assertEqual(rt.discover()["pid"], record["pid"])
            finally:
                if rt.stop():
                    for _ in range(100):
                        if '"event": "exit"' in path.read_text():
                            break
                        time.sleep(.05)
            self.assertIn('"event": "exit"', path.read_text())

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
                cli = subprocess.run([sys.executable, str(rt.ROOT / "petex.py")],
                                     capture_output=True, check=True, timeout=120)
                pid = rt.discover()["pid"]
                self.assertIn(rt.discover()["url"].encode(), cli.stdout)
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
