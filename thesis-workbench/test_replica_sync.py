import copy
import hashlib
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
import replica_sync as rs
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
