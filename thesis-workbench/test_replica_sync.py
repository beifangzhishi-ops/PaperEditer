import copy
import hashlib
import io
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock

from PIL import Image
import replica_sync as rs
from replica_manager import Manager
import server
from document import create_document
from paragraphs import rebuild


class MemoryEndpoint:
    def __init__(self, snapshot=None):
        self.value = copy.deepcopy(snapshot)
        self.images = {}
        self.writes = 0
        self.fail = None

    def read(self):
        return copy.deepcopy(self.value)

    def compare_and_swap(self, expected, value, image):
        if self.fail:
            fail, self.fail = self.fail, None
            fail()
        if rs.token(self.value) != expected:
            raise rs.StaleReplica("Concurrent edit")
        for h in value["images"].values():
            if h not in self.images:
                self.images[h] = image(h)
        self.value = copy.deepcopy(value)
        self.writes += 1

    def image(self, digest):
        return self.images.get(digest)


def snapshot(body="First.\n\nSecond.\n"):
    state = {"title": "Example", "thesis": [
        rs.node_projection(dict(id="sec", title="Chapter", parent=None, level=1,
                                order=0, number="", file="thesis/sec.md", source="",
                                body=body), "thesis")], "blocks": [], "trash": []}
    return {"state": state, "images": {}, "paragraphs": rebuild(None, state)}


def change(endpoint, body):
    old = endpoint.read()
    value = copy.deepcopy(old)
    value["state"]["thesis"][0]["body"] = body
    value["paragraphs"] = rebuild({**old["state"], "paragraphs": old["paragraphs"]}, value["state"])
    endpoint.value = value


class ReplicaTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="replica-test-", dir=Path(__file__).parent)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.coordinator = rs.Coordinator(self.root / "journal", server.validate_document_state)
        self.ident = "a" * 32
        self.local, self.remote = MemoryEndpoint(snapshot()), MemoryEndpoint()
        self.assertEqual(self.sync()["status"], "synced")

    def sync(self, **kwargs):
        return self.coordinator.sync(self.ident, self.local, self.remote, **kwargs)

    def test_bidirectional_and_noop(self):
        self.assertEqual(self.local.value, self.remote.value)
        change(self.local, "Mine.\n\nSecond.\n")
        change(self.remote, "First.\n\nTheirs.\n")
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.local.value, self.remote.value)
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"], "Mine.\n\nTheirs.\n")
        writes = self.local.writes + self.remote.writes
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.local.writes + self.remote.writes, writes)

    def test_document_pause_and_stale_review(self):
        change(self.local, "Mine.\n\nSecond.\n")
        change(self.remote, "Theirs.\n\nSecond.\n")
        self.assertEqual(self.sync()["status"], "paused")
        old = self.coordinator.preview(self.ident, self.local, self.remote)
        change(self.remote, "Theirs revised.\n\nSecond.\n")
        self.assertEqual(self.sync()["status"], "paused")
        # A different document continues normally.
        self.assertEqual(self.coordinator.sync("b"*32, MemoryEndpoint(snapshot()), MemoryEndpoint())["status"], "synced")
        with self.assertRaises(rs.StaleReplica):
            self.sync(choices={c["key"]: "remote" for c in old["conflicts"]}, expected=old["versions"])
        latest = self.coordinator.preview(self.ident, self.local, self.remote)
        self.assertEqual(self.sync(choices={c["key"]: "remote" for c in latest["conflicts"]}, expected=latest["versions"])["status"], "synced")
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"], "Theirs revised.\n\nSecond.\n")

    def test_crash_after_first_write(self):
        change(self.local, "Mine.\n\nSecond.\n")
        change(self.remote, "First.\n\nTheirs.\n")
        def broken():
            raise OSError("Simulated transport failure")
        self.remote.fail = broken
        with self.assertRaises(OSError):
            self.sync()
        self.assertEqual(self.coordinator.status(self.ident)["status"], "applying")
        self.coordinator = rs.Coordinator(self.root / "journal", server.validate_document_state)
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.local.value, self.remote.value)

    def test_racing_edit_never_overwritten(self):
        change(self.local, "Mine.\n\nSecond.\n")
        change(self.remote, "First.\n\nTheirs.\n")
        self.remote.fail = lambda: change(self.remote, "Fresh edit.\n")
        self.assertEqual(self.sync()["status"], "interrupted")
        self.assertEqual(self.sync()["status"], "interrupted")
        self.assertEqual(self.remote.value["state"]["thesis"][0]["body"], "Fresh edit.\n")
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"], "Mine.\n\nTheirs.\n")

    def test_missing_or_uninitialized_replica_not_overwritten(self):
        self.remote.value = None
        self.assertEqual(self.sync()["status"], "missing")
        self.assertIsNone(self.remote.value)
        other = MemoryEndpoint(snapshot("Independent."))
        self.assertEqual(self.coordinator.sync("c"*32, self.local, other)["status"], "uninitialized")

    def test_malicious_paths_and_resource_data_rejected(self):
        old = self.local.read()
        self.remote.value["state"]["thesis"][0]["source"] = "C:/private/secrets.txt"
        with self.assertRaises(ValueError):
            self.sync()
        self.assertEqual(self.local.value, old)
        self.remote.value = copy.deepcopy(old)
        self.remote.value["state"]["thesis"][0]["file"] = "../../private.md"
        with self.assertRaises(ValueError):
            self.sync()
        self.assertEqual(self.local.value, old)
        with self.assertRaises(Exception):
            rs.image_bytes(b"not an image", hashlib.sha256(b"not an image").hexdigest(), "evil.png")

    def test_raster_validation_uses_actual_format(self):
        png=io.BytesIO()
        Image.new("RGB",(12,12)).save(png,format="PNG")
        data=png.getvalue()
        digest=hashlib.sha256(data).hexdigest()
        self.assertEqual(rs.image_bytes(data,digest,"valid.jpg"),data)
        with self.assertRaises(ValueError):
            rs.image_bytes(data,digest,"invalid.svg")
        bmp=io.BytesIO()
        Image.new("RGB",(12,12)).save(bmp,format="BMP")
        data=bmp.getvalue()
        with self.assertRaises(ValueError):
            rs.image_bytes(data,hashlib.sha256(data).hexdigest(),"invalid.png")

    def sharing_manager(self):
        manager=Manager.__new__(Manager)
        manager.lock=threading.RLock()
        manager.coordinator=self.coordinator
        manager.validator=server.validate_document_state
        manager.endpoints=lambda ident:(self.local,self.remote)
        manager.statuses={}
        manager.closing=set()
        manager.notify=lambda:None
        manager.supervisor=Mock()
        def control(action, **values):
            self.assertEqual(action,"unpublish")
            if rs.token(self.remote.read())!=values["expected"]:
                raise rs.StaleReplica("Concurrent edit")
            self.remote.value=None
        manager.supervisor.control.call.side_effect=control
        return manager

    def test_close_share_clean_local_only_and_republish(self):
        manager=self.sharing_manager()
        change(self.local,"Local only.\n")
        self.assertEqual(manager.close_share(self.ident),{"shared":False})
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"],"Local only.\n")
        self.assertIsNone(self.remote.value)
        self.assertEqual(self.coordinator.status(self.ident)["status"],"new")
        self.assertEqual(self.sync()["status"],"synced")

    def test_close_share_discard_stale_and_merge(self):
        manager=self.sharing_manager()
        change(self.remote,"Public edit.\n")
        preview=manager.close_share(self.ident)
        self.assertTrue(preview["requiresDecision"])
        self.assertIn(self.ident,manager.closing)
        change(self.remote,"New public edit.\n")
        with self.assertRaises(rs.StaleReplica):
            manager.close_share(self.ident,"discard",preview["versions"])
        preview=manager.close_share(self.ident)
        self.assertEqual(manager.close_share(self.ident,"discard",preview["versions"]),{"shared":False})
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"],"First.\n\nSecond.\n")
        self.assertEqual(self.sync()["status"],"synced")
        change(self.local,"Mine.\n\nSecond.\n")
        change(self.remote,"First.\n\nTheirs.\n")
        preview=manager.close_share(self.ident)
        self.assertEqual(preview["conflicts"],[])
        self.assertEqual(manager.close_share(self.ident,"merge",preview["versions"],{}),{"shared":False})
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"],"Mine.\n\nTheirs.\n")

    def test_close_share_conflict(self):
        manager=self.sharing_manager()
        change(self.local,"Mine.\n")
        change(self.remote,"Theirs.\n")
        preview=manager.close_share(self.ident)
        self.assertTrue(preview["conflicts"])
        choices={c["key"]:"remote" for c in preview["conflicts"]}
        self.assertEqual(manager.close_share(self.ident,"merge",preview["versions"],choices),{"shared":False})
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"],"Theirs.\n")

    def test_sharing_migrates_once(self):
        path=self.root/"settings.json"
        original={"a"*32:"old.json"}
        with patch.object(server,"CONFIG",path),patch.object(server,"registered_history_paths",side_effect=lambda:original.copy()):
            self.assertEqual(server.shared_ids(),{"a"*32})
            original["b"*32]="new.json"
            self.assertEqual(server.shared_ids(),{"a"*32})
            server.save_sharing("b"*32,True)
            server.save_sharing("a"*32,False)
            self.assertEqual(server.shared_documents(),{"b"*32:"new.json"})


class DocumentAdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="replica-doc-test-", dir=Path(__file__).parent)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        env = patch.dict(os.environ, {"PAPEREDITER_HISTORY_DIR": str(self.root/"history"), "PAPEREDITER_USER_DIR": str(self.root/"profile")})
        env.start()
        self.addCleanup(env.stop)
        self.master = create_document(self.root/"master.json", server.validate_document_state)
        self.peer = create_document(self.root/"peer.json", server.validate_document_state)
        self.local = rs.DocumentEndpoint(self.master, self.root/"master-resources", incoming_public=True)
        self.remote = rs.DocumentEndpoint(self.peer, self.root/"peer-resources")
        self.coordinator = rs.Coordinator(self.root/"journal", server.validate_document_state)

    def test_copied_assets_reuse_registered_paths_and_missing_refs_sync(self):
        import collaboration
        image = io.BytesIO()
        Image.new("RGB", (8, 8), "red").save(image, format="PNG")
        self.peer.upload("figure.png", image.getvalue())
        alias = "pe-copy-" + self.peer.id + "--figure.png"
        missing = "pe-copy-" + "f"*32 + "--missing.png"
        state = self.master.state()
        state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0, number="",
                                file="thesis/sec.md", source="", body=f"![Copied](/assets/{alias})\n\n![Missing](/assets/{missing})\n")]
        def lookup(ident, local=False):
            if ident != self.peer.id:raise ValueError("Unknown registered document")
            self.assertTrue(local)
            return self.peer
        with patch.object(server, "registered_document", side_effect=lookup), patch.object(server, "current_package", return_value=self.master):
            self.assertEqual(server.save(state)[0], 200)
        with self.peer.transaction() as peer, self.master.transaction() as master:
            self.assertEqual(master["assets"][alias], peer["assets"]["figure.png"])
            self.assertEqual(master["assetHashes"][alias], peer["assetHashes"]["figure.png"])
            self.assertNotIn(missing, master["assets"])
        self.assertEqual(self.master.asset(alias), image.getvalue())
        with self.assertRaises(FileNotFoundError):
            self.master.asset(missing)
        # A public paste cannot resolve an unshared private document.
        with collaboration.as_actor({"id": "public-test", "name": "Public test"}), patch.object(server, "public_document", side_effect=ValueError("Unknown")), patch.object(server, "registered_document") as private:
            self.assertIsNone(server.copied_asset_registration(alias))
            private.assert_not_called()
        # An unresolved alias travels as ordinary body content, not a path or
        # an invalid image transfer. Known bytes still travel over safe RPC.
        snapshot = self.local.read()
        self.assertIn(alias, snapshot["images"])
        self.assertNotIn(missing, snapshot["images"])
        self.remote.compare_and_swap(rs.token(self.remote.read()), snapshot, self.local.image)
        self.assertEqual(self.remote.read(), snapshot)
        self.assertEqual(self.peer.asset(alias), image.getvalue())
        with self.assertRaises(FileNotFoundError):
            self.peer.asset(missing)
        # An alias imported from public sync cannot later resolve a private
        # resource just because the trusted master performs a normal save.
        with patch.object(server, "copied_asset_registration") as resolver, patch.object(server, "current_package", return_value=self.master):
            state = self.master.state()
            state["thesis"][0]["body"] += "\nEdit.\n"
            self.assertEqual(server.save(state)[0], 200)
            resolver.assert_not_called()
        bad = copy.deepcopy(snapshot)
        bad["state"]["thesis"][0]["body"] += "\n![Unknown](/assets/unknown.png)\n"
        bad["paragraphs"] = rebuild(None,bad["state"])
        with self.assertRaises(ValueError):
            rs.validate(bad, server.validate_document_state)

    def test_clipboard_absolute_paths_without_source_lookup(self):
        image = io.BytesIO()
        Image.new("RGB", (8, 8), "red").save(image, format="PNG")
        source = self.root / "public-original.png"
        source.write_bytes(image.getvalue())
        alias = "pe-copy-" + "a"*32 + "--image.png"
        missing = "pe-copy-" + "b"*32 + "--image.png"
        missing_path = self.root / "not-present.png"
        state = self.master.state()
        state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0, number="",
                                file="thesis/sec.md", source="", body=f"![Copied](/assets/{alias})\n\n![Missing](/assets/{missing})\n")]
        state["clipboardAssets"] = {alias: str(source), missing: str(missing_path)}
        with patch.object(server, "copied_asset_registration") as lookup, patch.object(server, "current_package", return_value=self.master):
            code, result = server.save(state)
            self.assertEqual(code, 200)
            lookup.assert_not_called()
        self.assertEqual(result["assetPaths"], state["clipboardAssets"])
        self.assertEqual(self.master.asset(alias), image.getvalue())
        with self.assertRaises(FileNotFoundError):
            self.master.asset(missing)
        snapshot = self.local.read()
        self.assertIn(alias, snapshot["images"])
        self.assertNotIn(missing, snapshot["images"])
        self.assertNotIn(str(source), str(snapshot))
        self.assertNotIn(str(missing_path), str(snapshot))
        # The unchanged sync protocol imports bytes, not a clipboard path.
        self.remote.compare_and_swap(rs.token(self.remote.read()), snapshot, self.local.image)
        with self.peer.transaction() as doc:
            self.assertNotEqual(doc["assets"][alias], str(source))
            self.assertNotIn(missing, doc["assets"])

    def test_portable_images_real_documents_and_history(self):
        state = self.master.state()
        state["title"] = "Example"
        state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0, number="",
                                file="thesis/original.md", source=str(self.root/"private.tex"), body="First.\n\nSecond.\n")]
        self.assertEqual(self.master.save(state)[0], 200)
        old = self.master.history.head()
        # Simulate replica initialization with a known empty snapshot.
        self.remote.compare_and_swap(rs.token(self.remote.read()), self.local.read(), self.local.image)
        self.assertEqual(self.coordinator.sync(self.master.id, self.local, self.remote)["status"], "uninitialized")
        # Initial provisioning is a separate transport action; now establish a verified shared baseline.
        self.coordinator._save(self.master.id, {"status":"synced","base":self.local.read()})
        self.assertEqual(self.local.read(), self.remote.read())
        self.assertNotIn(str(self.root), str(self.remote.read()))
        image = io.BytesIO()
        Image.new("RGB", (8, 8), "red").save(image, format="PNG")
        self.peer.upload("figure.png", image.getvalue())
        state = self.peer.state()
        state["thesis"][0]["body"] += "\n![Example](/assets/figure.png)\n"
        self.assertEqual(self.peer.save(state)[0], 200)
        self.assertEqual(self.coordinator.sync(self.master.id, self.local, self.remote)["status"], "synced")
        self.assertEqual(self.master.asset("figure.png"), image.getvalue())
        with self.master.transaction() as doc:
            self.assertEqual(doc["thesis"][0]["source"], str(self.root/"private.tex"))
            self.assertEqual(doc["thesis"][0]["file"], "thesis/original.md")
            self.assertTrue(doc["remoteEdited"])
            self.assertEqual(Path(doc["assets"]["figure.png"]).parent, self.root/"master-resources")
        self.assertEqual(self.master.history.item(old)["thesis"][0]["body"], "First.\n\nSecond.\n")
        self.assertEqual(self.local.read(), self.remote.read())


if __name__ == "__main__":
    unittest.main()
