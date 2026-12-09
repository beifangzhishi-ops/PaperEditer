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
        manager.coordinator=self.coordinator
        manager.catalog=lambda:{self.ident:'doc.json'}
        visible={self.ident:'doc.json'}
        manager.visibility=lambda:visible.copy()
        manager.endpoints=lambda ident:(self.local,self.remote)
        manager.statuses={}
        manager.stop_event=threading.Event()
        manager.paused=False
        manager.notify=lambda:None
        manager.supervisor=Mock()
        def control(action, **values):
            if action=='status':return {'documents':[self.ident]}
            self.assertEqual(action,'visibility')
            self.assertEqual(values['ids'],sorted(visible))
            return {'ok':True}
        manager.supervisor.control.call.side_effect=control
        change(self.remote,'Public edit.\n\nSecond.\n')
        visible.clear()
        manager.update_visibility()
        self.assertIsNotNone(self.remote.read())
        manager.sync_once()
        self.assertEqual(self.local.read(),self.remote.read())
        self.assertEqual(self.local.read()['state']['thesis'][0]['body'],'Public edit.\n\nSecond.\n')
        change(self.local,'Public edit.\n\nPrivate while hidden.\n')
        manager.sync_once()
        self.assertEqual(self.local.read(),self.remote.read())
        visible[self.ident]='doc.json'
        manager.update_visibility()
        self.assertEqual(self.coordinator.status(self.ident)['status'],'synced')
        self.assertEqual(self.local.read(),self.remote.read())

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
            self.assertEqual(server.replica_documents(),original)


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

    def test_shared_history_boundary_bidirectional_and_tags(self):
        import collaboration
        import collab_branches
        import replica_versions as rv
        def save(doc, body):
            state=doc.state()
            state['title']='History example'
            state['thesis']=[dict(id='sec',title='Chapter',parent=None,level=1,order=0,number='',file='thesis/sec.md',source='',body=body)]
            self.assertEqual(doc.save(state)[0],200)
            return doc.history.head()
        first=save(self.master,'First.\n\nSecond.\n')
        second=save(self.master,'Before sharing.\n\nSecond.\n')
        self.master.tag(first,'Pre-share milestone')
        self.local.history_mark_start()
        self.remote.compare_and_swap(rs.token(self.remote.read()),self.local.read(),self.local.image)
        self.coordinator._save(self.master.id,{'status':'synced','base':self.local.read()})
        def sync():return self.coordinator.sync(self.master.id,self.local,self.remote)
        with patch.object(rv,'BATCH',1):
            result=sync()['history']
            self.assertTrue(result['done']);self.assertEqual(result['total'],1)
        def common():
            a=self.master.history_list()['items'];b=self.peer.history_list()['items']
            self.assertEqual(a[:len(b)],b)
            self.assertNotIn(first,[r['id'] for r in b])
            for entry in b:
                oid=entry['id'];self.assertEqual(self.local.history_get([oid]),self.remote.history_get([oid]))
            return b
        rows=common()
        self.assertEqual([r['id'] for r in rows],[second])
        self.assertIn(first,[r['id'] for r in self.master.history_list()['items']])
        with self.assertRaises(ValueError):self.peer.history.item(first)
        local_id=save(self.master,'Local edit.\n\nSecond.\n')
        actor={'id':'b'*32,'name':'Remote collaborator'}
        # Exercise shared-replica history independently of personal editing.
        # The trusted replica layer writes shared snapshots, not user drafts.
        with collab_branches.editor_scope(False), collaboration.as_actor(actor):
            public_id=save(self.peer,'Before sharing.\n\nPublic edit.\n')
            self.peer.tag(public_id,'Remote milestone')
        self.assertTrue(sync()['history']['done'])
        rows=common()
        ids=[r['id'] for r in rows]
        self.assertLess(ids.index(public_id),ids.index(local_id))
        public=next(r for r in rows if r['id']==public_id)
        self.assertEqual(public['authorId'],actor['id']);self.assertEqual(public['tag']['name'],'Remote milestone')
        self.assertEqual(self.master.state()['thesis'][0]['body'],'Local edit.\n\nPublic edit.\n')
        self.peer.tag(second,'Renamed from public')
        self.assertTrue(sync()['history']['done'])
        self.assertEqual(next(r for r in common() if r['id']==second)['tag']['name'],'Renamed from public')
        self.master.tag(second,clear=True)
        self.assertTrue(sync()['history']['done'])
        self.assertIsNone(next(r for r in common() if r['id']==second)['tag'])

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
        bad["state"]["thesis"][0]["body"] += "\n![Invalid](/assets/../unknown.png)\n"
        bad["paragraphs"] = rebuild(None,bad["state"])
        with self.assertRaises(ValueError):
            rs.validate(bad, server.validate_document_state)

    def test_private_sync_reads_only_document_and_managed_resource_roots(self):
        directory = self.root / "sandbox"
        directory.mkdir()
        master = create_document(directory / "master.json", server.validate_document_state)
        local = rs.DocumentEndpoint(master, self.root / "managed-incoming", incoming_public=True)
        remote = MemoryEndpoint()
        outside = self.root / "outside.png"
        inside = directory / "inside.png"
        for path, color in ((outside, "red"), (inside, "blue")):
            Image.new("RGB", (8, 8), color).save(path)
        outside_digest = hashlib.sha256(outside.read_bytes()).hexdigest()
        inside_digest = hashlib.sha256(inside.read_bytes()).hexdigest()
        outside_name = "pe-copy-" + "a" * 32 + "--outside.png"
        inside_name = "pe-copy-" + "b" * 32 + "--inside.png"
        state = master.state()
        state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0, number="",
                                file="thesis/sec.md", source="", body=f"![Outside](/assets/{outside_name})\n![Inside](/assets/{inside_name})\n")]
        state["clipboardAssets"] = {outside_name: str(outside), inside_name: str(inside)}
        self.assertEqual(master.save(state)[0], 200)
        original_hash = rs.file_hash
        def checked_hash(path):
            self.assertNotEqual(Path(path).resolve(), outside.resolve())
            return original_hash(path)
        with patch.object(rs, "file_hash", side_effect=checked_hash):
            self.assertEqual(local.read()["images"], {inside_name: inside_digest})
            self.assertIsNone(local.image(outside_digest))
            self.assertEqual(local.image(inside_digest), inside.read_bytes())
            self.assertEqual(self.coordinator.sync(master.id, local, remote)["status"], "synced")
            self.assertNotIn(outside_name, remote.read()["images"])
            # Even a matching remote hash cannot activate a blocked local path.
            remote.value["images"][outside_name] = outside_digest
            remote.images[outside_digest] = outside.read_bytes()
            self.assertEqual(self.coordinator.sync(master.id, local, remote)["status"], "synced")
            self.assertNotIn(outside_name, remote.read()["images"])
            # A real public document drops the active registration but retains
            # its independently stored historical bytes.
            real_remote = rs.DocumentEndpoint(self.peer, self.root / "peer-resources")
            real_remote.compare_and_swap(rs.token(real_remote.read()), local.read(), local.image)
        self.peer.upload(outside_name, outside.read_bytes())
        with self.peer.transaction() as peer:
            published_path = Path(peer["assets"][outside_name])
        self.assertEqual(self.coordinator.sync(master.id, local, real_remote)["status"], "synced")
        self.assertNotIn(outside_name, real_remote.read()["images"])
        self.assertTrue(published_path.is_file())
        self.assertEqual(master.asset(outside_name), outside.read_bytes())
        self.assertIsNone(local.resource_path(directory / ".." / "outside.png"))
        # Exercise resolved-path rejection without requiring Windows symlink privilege.
        link = directory / "link.png"
        resolve = Path.resolve
        def resolve_link(path, *args, **kwargs):
            return outside if path == link else resolve(path, *args, **kwargs)
        with patch.object(type(link), "resolve", resolve_link):
            self.assertIsNone(local.resource_path(link))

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
