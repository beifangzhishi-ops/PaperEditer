import json
import os
import socket
import subprocess
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

import local_runtime as rt
import server


class RuntimeTests(unittest.TestCase):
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
        $acl = Get-Acl -LiteralPath $path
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

    def test_migration_preserves_originals(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "legacy"
            source.mkdir()
            rt.write_json(source / "workspace.local.json", {"favorites": ["C:/example.json"]})
            rt.write_json(source / "history/index.json", {"example": {"path": "C:/example.json"}})
            rt.migrate_legacy(source, root / "profile")
            self.assertEqual((source / "workspace.local.json").read_bytes(), (root / "profile/settings.json").read_bytes())
            self.assertEqual((source / "history/index.json").read_bytes(), (root / "profile/history/index.json").read_bytes())
            with self.assertRaises(FileExistsError):
                rt.migrate_legacy(source, root / "profile")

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
