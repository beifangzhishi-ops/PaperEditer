"""Real Windows sandbox + independent Git profile integration, opt-in."""
import json
import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch
import urllib.request
import urllib.error

import collaboration
import replica_manager
import replica_sync
from replica_transport import RemoteEndpoint
from document import create_document
import server


@unittest.skipUnless(os.name == "nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE") == "1", "Opt-in Windows integration")
class IntegrationTests(unittest.TestCase):
    def test_real_public_runtime(self):
        with tempfile.TemporaryDirectory(prefix="pe-replica-integration-") as tmp:
            root = Path(tmp)
            profile = root/"private-profile"
            profile.mkdir()
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(profile), "PAPEREDITER_HISTORY_DIR": str(profile/"history")}):
                with socket.socket() as s:
                    s.bind(("127.0.0.1", 0))
                    port = s.getsockname()[1]
                cfg = {**collaboration.DEFAULTS, "enabled":True, "port":port, "anonymousEnabled":True}
                collaboration.save_config(cfg)
                account = collaboration.Accounts().create("Test user", "Example-password-123")
                master = create_document(root/"private-paper.json", server.validate_document_state)
                state = master.state()
                state["title"] = "Example"
                state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0,
                                        number="", file="thesis/sec.md", source="", body="First.\n\nSecond.\n")]
                self.assertEqual(master.save(state)[0], 200)
                supervisor = replica_manager.Supervisor(profile/"runtime"/"public-isolation")
                try:
                    control = supervisor.start(cfg)
                    self.assertEqual(control.call("accounts")[0]["id"], account)
                    local = replica_sync.DocumentEndpoint(master, profile/"incoming", incoming_public=True)
                    remote = RemoteEndpoint(control, master.id, master.filename.name, server.validate_document_state)
                    coordinator = replica_sync.Coordinator(profile/"journal", server.validate_document_state)
                    self.assertEqual(coordinator.sync(master.id, local, remote)["status"], "synced")
                    self.assertEqual(local.read(), remote.read())
                    url = "http://127.0.0.1:"+str(port)
                    def req(path, body=None, cookie=None):
                        headers = {"Content-Type":"application/json"}
                        if cookie:
                            headers["Cookie"] = cookie
                        request = urllib.request.Request(url+path, data=json.dumps(body).encode() if body is not None else None, headers=headers)
                        with urllib.request.urlopen(request, timeout=15) as response:
                            return response.read(), response.headers
                    _, headers = req("/api/auth/login", {"name":"Test user","password":"Example-password-123"})
                    cookie = headers["Set-Cookie"].split(";")[0]
                    catalog, _ = req("/api/workspaces", cookie=cookie)
                    self.assertEqual(json.loads(catalog)["files"][0]["id"], master.id)
                    payload = json.loads(req("/api/state?doc="+master.id, cookie=cookie)[0])
                    payload["thesis"][0]["body"] = "First.\n\nPublic.\n"
                    headers = {"Content-Type":"application/json", "Cookie":cookie, "X-PaperEditer-Workspace":master.id}
                    request = urllib.request.Request(url+"/api/save", data=json.dumps(payload).encode(), headers=headers)
                    with urllib.request.urlopen(request, timeout=15) as response:
                        self.assertEqual(response.status, 200)
                    self.assertEqual(master.state()["thesis"][0]["body"], "First.\n\nSecond.\n")
                    self.assertEqual(coordinator.sync(master.id, local, remote)["status"], "synced")
                    self.assertEqual(master.state()["thesis"][0]["body"], "First.\n\nPublic.\n")
                    with self.assertRaises(urllib.error.HTTPError) as exc:
                        req("/api/collaboration", cookie=cookie)
                    self.assertEqual(exc.exception.code, 404)
                except BaseException:
                    # Test-only diagnostics; never read a real untrusted
                    # runtime's log from the trusted service.
                    for log in (profile/"runtime"/"public-isolation").glob("data-*/worker-error.log"):
                        print(log.read_text(encoding="utf-8"))
                    raise
                finally:
                    supervisor.stop()
                    if supervisor.meta.is_file():
                        import replica_sandbox
                        ident = json.loads(supervisor.meta.read_bytes())["id"]
                        replica_sandbox.userenv.DeleteAppContainerProfile("PaperEditer.Public."+ident)


if __name__ == "__main__":
    unittest.main()
