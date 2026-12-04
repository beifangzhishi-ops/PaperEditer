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
from local_runtime import prepare_profile
import server


@unittest.skipUnless(os.name == "nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE") == "1", "Opt-in Windows integration")
class IntegrationTests(unittest.TestCase):
    def test_real_public_runtime(self):
        with tempfile.TemporaryDirectory(prefix="pe-replica-integration-") as tmp:
            root = Path(tmp)
            profile = root/"private-profile"
            prepare_profile(profile)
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
                    def req(path, body=None, cookie=None, extra=None):
                        headers = {"Content-Type":"application/json", **(extra or {})}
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
                    # History is user-visible, and public MCP uses the same
                    # backend. Exercise both while still inside AppContainer.
                    ident=master.id
                    hurl="/api/history?workspace="+ident+"&doc="+ident
                    scope={"X-PaperEditer-Workspace":ident,"X-PaperEditer-Document":ident}
                    def webstate():
                        return json.loads(req("/api/state?doc="+ident,cookie=cookie)[0])
                    def save_public(body):
                        st=webstate();st["thesis"][0]["body"]=body
                        return json.loads(req("/api/save",st,cookie,scope)[0])
                    history=json.loads(req(hurl,cookie=cookie)[0])["items"]
                    self.assertEqual(history[0]["authorId"],account)
                    self.assertGreaterEqual(len(history),2)
                    previous=history[-1]["id"]
                    req("/api/history/tag",{"id":history[0]["id"],"name":"Reviewed"},cookie,scope)
                    self.assertEqual(json.loads(req(hurl,cookie=cookie)[0])["items"][0]["tag"]["name"],"Reviewed")
                    past=json.loads(req("/api/history/item?id="+previous+"&workspace="+ident+"&doc="+ident,cookie=cookie)[0])
                    self.assertEqual(past["thesis"][0]["body"],"First.\n\nSecond.\n")
                    key=json.loads(req("/api/account",cookie=cookie)[0])["key"]
                    def mcp(name,arguments):
                        body={"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}}
                        return json.loads(req("/mcp",body,extra={"Authorization":"Bearer "+key})[0])["result"]
                    result=mcp("edit",{"document":ident,"revision":webstate()["revision"],"operations":[{"op":"update","id":"sec","body":"First.\n\nMCP.\n"}]})
                    self.assertFalse(result.get("isError"),result)
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nMCP.\n")
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    # Both sides can edit while the document is paused.
                    a=master.state();a["thesis"][0]["body"]="Local.\n\nMCP.\n";self.assertEqual(master.save(a)[0],200)
                    save_public("Remote.\n\nMCP.\n")
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"paused")
                    save_public("Remote revised.\n\nMCP.\n")
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"paused")
                    plan=coordinator.preview(ident,local,remote)
                    self.assertEqual(coordinator.sync(ident,local,remote,choices={c["key"]:"remote" for c in plan["conflicts"]},expected=plan["versions"])["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"Remote revised.\n\nMCP.\n")
                    # Restore inside the worker, then propagate restoration.
                    req("/api/history/restore",{"id":previous,"revision":webstate()["revision"]},cookie,scope)
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nSecond.\n")
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    a=master.state();a["thesis"][0]["body"]="Master changed.\n\nSecond.\n";self.assertEqual(master.save(a)[0],200)
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(webstate()["thesis"][0]["body"],"Master changed.\n\nSecond.\n")
                    # Restart same generation: account, document and history persist.
                    supervisor.stop()
                    control=supervisor.start(cfg)
                    self.assertEqual(webstate()["thesis"][0]["body"],"Master changed.\n\nSecond.\n")
                    self.assertGreaterEqual(len(json.loads(req(hurl,cookie=cookie)[0])["items"]),5)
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
