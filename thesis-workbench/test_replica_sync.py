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

    def blocked_images(self):
        return set()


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
        env = patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(self.root / "profile"), "PAPEREDITER_HISTORY_DIR": str(self.root / "history")})
        env.start()
        self.addCleanup(env.stop)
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
        self.assertTrue(any(c["rendered"]["remote"]["body"].startswith("Theirs revised.") for c in latest["conflicts"]))
        writes=self.local.writes+self.remote.writes
        checked=self.coordinator.preview(self.ident,self.local,self.remote,
                                         choices={c["key"]:"remote" for c in latest["conflicts"]},expected=latest["versions"])
        self.assertEqual(checked["status"],"ready")
        self.assertEqual(self.local.writes+self.remote.writes,writes)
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
        self.assertEqual(self.sync()["status"], "retrying")
        self.assertEqual(self.sync()["status"], "paused")
        self.assertEqual(self.remote.value["state"]["thesis"][0]["body"], "Fresh edit.\n")
        self.assertEqual(self.local.value["state"]["thesis"][0]["body"], "Mine.\n\nTheirs.\n")

    def test_partial_write_retry_preserves_new_edit_and_revert(self):
        for fresh in ('First.\n\nNew remote edit.\n', 'First.\n\nSecond.\n'):
            with self.subTest(fresh=fresh):
                change(self.local, 'Mine.\n\nSecond.\n')
                change(self.remote, 'First.\n\nTheirs.\n')
                self.remote.fail = lambda: change(self.remote, fresh)
                self.assertEqual(self.sync()['status'], 'retrying')
                self.assertEqual(self.sync()['status'], 'synced')
                self.assertEqual(self.local.value, self.remote.value)
                self.assertEqual(self.local.value['state']['thesis'][0]['body'], fresh.replace('First.', 'Mine.'))
                change(self.local, 'First.\n\nSecond.\n')
                self.assertEqual(self.sync()['status'], 'synced')

    def test_conflict_disappears_automatically(self):
        change(self.local, 'Mine.\n\nSecond.\n')
        change(self.remote, 'Theirs.\n\nSecond.\n')
        self.assertEqual(self.sync()['status'], 'paused')
        change(self.remote, 'First.\n\nChanged second.\n')
        self.assertEqual(self.sync()['status'], 'synced')
        self.assertEqual(self.local.value['state']['thesis'][0]['body'], 'Mine.\n\nChanged second.\n')
        self.assertEqual(self.local.value, self.remote.value)

    def test_independent_annotations_on_same_paragraph(self):
        for endpoint, ident, body in [(self.local, 'block-a', '[[embed:block-a]]First.\n\nSecond.\n'),
                                      (self.remote, 'block-b', 'First[[embed:block-b]].\n\nSecond.\n')]:
            old = endpoint.read()
            change(endpoint, body)
            state = endpoint.value['state']
            state['blocks'].append(rs.node_projection(dict(id=ident, parent=None, level=1, order=0,
                                                           body=ident, file='blocks/note.md', source=''), 'blocks'))
            endpoint.value['paragraphs'] = rebuild({**old['state'], 'paragraphs': old['paragraphs']}, state)
        self.assertEqual(self.sync()['status'], 'synced')
        self.assertEqual(self.local.value, self.remote.value)
        state = self.local.value['state']
        self.assertEqual([n['id'] for n in state['blocks']], ['block-a', 'block-b'])
        self.assertEqual(state['thesis'][0]['body'], '[[embed:block-a]]First[[embed:block-b]].\n\nSecond.\n')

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

    def test_hidden_replica_keeps_synchronizing(self):
        manager=Manager.__new__(Manager)
        manager.lock=threading.RLock()
        manager.catalog=lambda:{self.ident:'project/main.tex'}
        visible={self.ident:'project/main.tex'}
        manager.visibility=lambda:visible.copy()
        manager.local_identity=lambda ident:ident
        manager.request_sync=Mock()
        manager.supervisor=Mock()
        manager.paused=False
        visible.clear()
        manager.update_visibility()
        manager.supervisor.control.call.assert_called_once_with('visibility',ids=[])
        manager.sync_once()
        manager.request_sync.assert_called_once_with(self.ident)
        manager.paused=True
        manager.sync_once()
        manager.request_sync.assert_called_once_with(self.ident)

    def test_native_sharing_starts_private(self):
        path=self.root/"settings.json"
        registry={"a"*32:str(self.root/"first"/"main.tex"),"b"*32:str(self.root/"second"/"main.tex")}
        with patch.object(server,"CONFIG",path),patch.object(server,"registered_history_paths",return_value=registry),patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"collaboration_available",return_value=True),patch.object(server,"public_identity",side_effect=lambda i:i):
            self.assertEqual(server.shared_ids(),set())
            server.save_sharing("b"*32,True)
            self.assertEqual(server.shared_documents(),{"b"*32:registry["b"*32]})
            self.assertEqual(server.replica_documents(),{"b"*32:registry["b"*32]})

if __name__ == "__main__":
    unittest.main()
