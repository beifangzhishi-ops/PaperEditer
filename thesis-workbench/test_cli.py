"""End-to-end CLI tests through the installed entry point and a real isolated HTTP server."""
import contextlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import threading
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import server
from document import Document, readonly
from install_cli import install
from paperedit import Client, APIError
from workspace import pack
import export_jobs


class CLITests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix=".test-cli-", dir=Path(__file__).resolve().parent)))
        stack.enter_context(patch.dict(os.environ, {"PAPEREDITER_HISTORY_DIR": str(self.root / "history"), "PAPEREDITER_USER_DIR": str(self.root / "profile")}))
        self.cwd = self.root / "caller dir"
        self.cwd.mkdir()
        for name, value in (("DATA", self.root / "data"), ("CONFIG", self.root / "config.json"), ("DEFAULT_WORKSPACE_DIR", self.root / "workspaces"), ("PACKAGE", None), ("WORKSPACE_ERROR", None)):
            stack.enter_context(patch.object(server, name, value))
        server.initialize_data()
        self.file = self.root / "论文 & 测试.json"
        self.other = self.root / "另一个.json"
        pack(server.DATA, self.file)
        pack(server.DATA, self.other)
        server.open_workspace(str(self.file))
        self.launcher = install(self.root / "bin")
        self.assertEqual(install(self.root / "bin"), self.launcher)
        self.env = dict(os.environ, PATH=str(self.launcher.parent) + os.pathsep + os.environ["PATH"])
        # Exercise the real bare command (CreateProcess searches the parent
        # PATH on Windows, not just the env argument of subprocess.run).
        stack.enter_context(patch.dict(os.environ, {"PATH": self.env["PATH"]}))
        self.assertEqual(Path(shutil.which("paperedit")).resolve(), self.launcher.resolve())

        class QuietHandler(server.Handler):
            def log_message(self, *_):
                pass

        self.http = server.WorkbenchServer(("127.0.0.1", 0), QuietHandler)
        stack.callback(self.http.server_close)
        thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        thread.start()
        stack.callback(thread.join, 5)
        stack.callback(self.http.shutdown)
        self.url = "http://127.0.0.1:" + str(self.http.server_address[1])

    def run_cli(self, *args, raw=None, success=True, explicit=True, offline=False):
        command = ["paperedit", "--url", self.url]
        if offline:
            command.append("--offline")
        if explicit:
            command.extend(["--workspace", str(self.file)])
        result = subprocess.run(command + list(args), cwd=self.cwd, env=self.env, input=raw,
                                capture_output=True, timeout=90)
        if not success:
            self.assertNotEqual(result.returncode, 0)
            return result.stderr.decode("utf-8")
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        if os.name == "nt":
            # A legacy PowerShell code page must not corrupt piped JSON.
            result.stdout.decode("ascii")
        return json.loads(result.stdout)


    def test_retired_writing_commands(self):
        for command in ('rules','list','search','read','edit','history','diff','tag','restore'):
            self.run_cli(command,success=False)

    def test_export_cli(self):
        provider=self.root/'export_provider.py'
        provider.write_text("import argparse,json,time\nfrom pathlib import Path\np=argparse.ArgumentParser();p.add_argument('--snapshot');p.add_argument('--format');p.add_argument('--result');a=p.parse_args()\nprint(json.dumps(dict(progress=30,stage='converting')),flush=True)\ntime.sleep(.5)\nPath(a.result).write_bytes(b'example export')\nprint(json.dumps(dict(progress=100,stage='complete')),flush=True)\n",encoding='utf-8')
        with patch.object(export_jobs,'user_dir',return_value=self.root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'builtin_command',return_value=[sys.executable,str(provider)]),patch.object(export_jobs.latex_provider,'validate_mapping'):
            self.assertTrue(self.run_cli('export-status')['enabled'])
            self.run_cli('export','pdf','--revision','stale',success=False)
            result=self.run_cli('export','latex','--output','test.zip')
            self.assertEqual(result['state'],'complete')
            self.assertEqual((self.cwd/'test.zip').read_bytes(),b'example export')
            self.assertEqual(self.run_cli('export-status',result['id'])['format'],'latex')
            self.run_cli('export-download',result['id'],'--output','test.zip',success=False)
            self.run_cli('export-download',result['id'],'--output','copy.zip',explicit=False)
            self.assertEqual((self.cwd/'copy.zip').read_bytes(),b'example export')
            self.run_cli('export-status',offline=True,success=False)
            provider.write_text('import time\ntime.sleep(60)\n',encoding='utf-8')
            job=self.run_cli('export','pdf');ident=job['id']
            self.assertIn(self.run_cli('export-cancel',ident)['state'],('cancelling','cancelled'))
            import time
            deadline=time.monotonic()+10
            while time.monotonic()<deadline:
                current=self.run_cli('export-status',ident)
                if current['state']=='cancelled':break
                time.sleep(.1)
            self.assertEqual(current['state'],'cancelled')
            self.run_cli('export-download',ident,success=False)

    def test_background_delivery_and_register(self):
        target=self.root/'delivery.json'
        current=self.run_cli('status',explicit=False)['workspace']['id']
        result=self.run_cli('new',str(target),'--background','--blank',explicit=False)
        self.assertNotEqual(result['id'],current)
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],current)
        self.assertEqual(json.loads(target.read_bytes())['thesis'],[])
        self.run_cli('forget',str(target),explicit=False)
        registered=self.run_cli('register',str(target),explicit=False)
        self.assertEqual(registered['id'],result['id'])
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],current)

    def test_new_example_and_offline_creation(self):
        target=self.root/'new document.json'
        new=self.run_cli('new',str(target),explicit=False)
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],new['id'])
        self.run_cli('new',str(target),explicit=False,success=False)
        self.run_cli('example',explicit=False,success=False)
        self.run_cli('forget',str(target),explicit=False)
        self.assertTrue(target.exists())
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],new['id'])
        offline=self.run_cli('new',str(self.root/'offline.json'),explicit=False,offline=True)
        self.assertNotEqual(offline['id'],new['id'])
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],new['id'])
        auto=self.run_cli('new',explicit=False)
        self.assertEqual(Path(auto['path']).parent,self.root/'workspaces')
        self.assertTrue(Path(auto['path']).is_file())
        self.assertEqual(self.run_cli('status',explicit=False)['workspace']['id'],auto['id'])


    def test_connection_failures_and_invalid_workspaces(self):
        before = self.file.read_bytes()
        with patch.object(Client, "request", side_effect=APIError(500,"test error")):
            with self.assertRaises(APIError):
                Client(str(self.file), self.url)
        with patch.object(Client, "request", side_effect=APIError(409,"no active document")):
            with self.assertRaises(APIError):
                Client(None,self.url)
        with patch.object(Client, "request", side_effect=urllib.error.URLError(TimeoutError("test timeout"))):
            with self.assertRaises(urllib.error.URLError):
                Client(str(self.file),self.url)
        with patch.object(Client, "request", side_effect=urllib.error.URLError(ConnectionRefusedError("test refusal"))):
            self.assertIsNotNone(Client(str(self.file),self.url).doc)
            with self.assertRaises(urllib.error.URLError):
                Client(str(self.file),"http://192.0.2.1:8191")
        with patch.object(Client, "request", return_value={"workspace":{"id":"directory"}}):
            with self.assertRaises(ValueError):
                Client(None,self.url)
        with self.assertRaises(ValueError):
            Client("relative.json",self.url)
        self.run_cli("open",str(self.root / "missing.json"),success=False,explicit=False)
        self.assertEqual(Path(self.run_cli("status",explicit=False)["workspace"]["path"]),self.file)
        self.assertEqual(self.file.read_bytes(),before)





if __name__ == "__main__":
    unittest.main()
