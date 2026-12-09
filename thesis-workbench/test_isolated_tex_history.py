"""Native source Git contract in the isolated worker, with no native Git calls."""
import os
import copy
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import collaboration
import document
import server
import replica_sync as rs
from PIL import Image
from document import Document, SnapshotDocument, create_document, EXAMPLE_IMAGE, EXAMPLE_IMAGE_PATH
from isolated_tex_history import IsolatedNativeHistory
from local_runtime import git_executable
from tex_history import NativeHistory


class IsolatedNativeHistoryTests(unittest.TestCase):
    def test_native_history_contract(self):
        with tempfile.TemporaryDirectory(prefix=".test-isolated-native-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            entry = root / "paper" / "main.tex"
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(root), "PAPEREDITER_HISTORY_DIR": str(root / "history")}):
                with patch.object(document, "ISOLATED_HISTORY", True), patch.object(document, "ensure_git", side_effect=AssertionError("Native Git invoked")):
                    doc = create_document(entry, server.validate_document_state, server.example_content())
                    history = doc.history
                    self.assertIsInstance(history, IsolatedNativeHistory)
                    first = history.head()
                    self.assertFalse(history.worktree_dirty())
                    self.assertEqual(history.historical_image(first, EXAMPLE_IMAGE), EXAMPLE_IMAGE_PATH.read_bytes())
                    state = doc.state()
                    original = state["thesis"][0]["body"]
                    state["thesis"][0]["body"] += "\n\nAn isolated source edit.\n"
                    self.assertEqual(doc.save(state)[0], 200)
                    second = history.head()
                    self.assertNotEqual(first, second)
                    self.assertEqual(history.item(first)["thesis"][0]["body"], original)
                    self.assertIn("An isolated source edit.", history.item(second)["thesis"][0]["body"])
                    self.assertEqual(doc.history_list()["total"], 2)
                    self.assertEqual(doc.tag(second, "Reviewed")["name"], "Reviewed")
                    self.assertEqual(SnapshotDocument(entry, server.validate_document_state).history_item(first)["thesis"][0]["body"], original)
                    self.assertEqual(doc.restore(first, doc.state()["revision"])[0], 200)
                    self.assertEqual(doc.state()["thesis"][0]["body"], original)
                    self.assertEqual(doc.history_list()["total"], 3)
                    head = history.head()
                    self.assertEqual(Document(entry, server.validate_document_state).history.head(), head)
                    with self.assertRaises(ValueError):
                        history.run("config", "core.hooksPath", "arbitrary")
                native = NativeHistory(entry, read_only=True)
                self.assertEqual(native.head(), head)
                self.assertEqual(native.item(second)["thesis"][0]["body"], state["thesis"][0]["body"])
                subprocess.run([git_executable(), "-C", str(entry.parent), "fsck", "--full"], check=True, capture_output=True)
                status = subprocess.check_output([git_executable(), "-C", str(entry.parent), "status", "--porcelain=v1"])
                self.assertEqual(status, b"")

    def test_native_replica_content_and_image_cas(self):
        def png(color):
            stream = io.BytesIO()
            Image.new("RGB", (8, 8), color).save(stream, format="PNG")
            return stream.getvalue()

        with tempfile.TemporaryDirectory(prefix=".test-native-replica-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(root), "PAPEREDITER_HISTORY_DIR": str(root / "history")}):
                with patch.object(document, "ISOLATED_HISTORY", True), patch.object(document, "ensure_git", side_effect=AssertionError("Native Git invoked")):
                    master = create_document(root / "master" / "main.tex", server.validate_document_state, server.example_content())
                    with master.transaction() as initial:
                        initial = copy.deepcopy(initial)
                    peer = create_document(root / "peer" / "main.tex", server.validate_document_state, initial)
                    local = rs.document_endpoint(master, root / "incoming", incoming_public=True)
                    remote = rs.document_endpoint(peer, root / "outgoing")
                    self.assertEqual(local.read(), remote.read())
                    coordinator = rs.Coordinator(root / "journal", server.validate_document_state)
                    coordinator._save(master.id, {"status": "synced", "base": local.read()})
                    def sync(**kw):
                        return coordinator._sync_content(master.id, local, remote, **kw)
                    def append(doc, index, text):
                        state = doc.state()
                        state["thesis"][index]["body"] += "\n\n" + text + "\n"
                        self.assertEqual(doc.save(state)[0], 200)
                    append(master, 0, "Private edit.")
                    append(peer, 1, "Public edit.")
                    self.assertEqual(sync()["status"], "synced")
                    self.assertEqual(local.read(), remote.read())
                    self.assertIn("Private edit.", peer.state()["thesis"][0]["body"])
                    self.assertIn("Public edit.", master.state()["thesis"][1]["body"])
                    original = peer.history.head()
                    old_image = peer.historical_asset(original, EXAMPLE_IMAGE)
                    image_path = master.filename.parent / "figures" / EXAMPLE_IMAGE
                    peer_path = peer.filename.parent / "figures" / EXAMPLE_IMAGE
                    image_path.write_bytes(png("red"))
                    master.scan()
                    self.assertEqual(sync()["status"], "synced")
                    self.assertEqual(peer_path.read_bytes(), png("red"))
                    self.assertEqual(peer.historical_asset(original, EXAMPLE_IMAGE), old_image)
                    self.assertEqual(peer.historical_asset(peer.history.head(), EXAMPLE_IMAGE), png("red"))
                    peer_path.write_bytes(png("blue"))
                    peer.scan()
                    self.assertEqual(sync()["status"], "synced")
                    self.assertEqual(image_path.read_bytes(), png("blue"))
                    image_path.write_bytes(png("green"))
                    peer_path.write_bytes(png("yellow"))
                    self.assertEqual(sync()["status"], "paused")
                    review = coordinator.preview(master.id, local, remote)
                    self.assertEqual([v["key"] for v in review["conflicts"]], ["image:" + EXAMPLE_IMAGE])
                    green = master.history.head()
                    self.assertEqual(sync(choices={"image:" + EXAMPLE_IMAGE: "remote"}, expected=review["versions"])["status"], "synced")
                    self.assertEqual(image_path.read_bytes(), png("yellow"))
                    self.assertEqual(master.historical_asset(green, EXAMPLE_IMAGE), png("green"))
                    self.assertEqual(local.read(), remote.read())
                    self.assertEqual(sync()["status"], "synced")
                    self.assertFalse(master.history.worktree_dirty())
                    self.assertFalse(peer.history.worktree_dirty())

    def test_worker_native_provision_reopen(self):
        import replica_worker as worker
        with tempfile.TemporaryDirectory(prefix=".test-native-provision-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(root), "PAPEREDITER_HISTORY_DIR": str(root / "history")}), patch.object(worker, "ROOT", root / "replicas"), patch.object(server, "CONFIG", root / "settings.json"), patch.object(server, "PACKAGE", None), patch.object(server, "PUBLIC_DOCS", {}), patch.object(document, "ISOLATED_HISTORY", True):
                master = create_document(root / "master" / "main.tex", server.validate_document_state, server.example_content())
                local = rs.document_endpoint(master, root / "incoming", incoming_public=True)
                snapshot = local.read()
                ident = "a" * 32
                with patch.object(worker, "cached_image", side_effect=lambda ident, digest: local.image(digest)):
                    remote = worker.create_replica(ident, "Test paper", snapshot, native=True)
                self.assertEqual(remote.document.id, ident)
                self.assertEqual(remote.read(), snapshot)
                self.assertTrue(remote.document.filename.is_file())
                self.assertEqual(remote.document.filename.name, "main.tex")
                with patch.object(server,"PUBLIC_ACCESS_IDS",frozenset()):
                    self.assertNotIn(ident, server.public_documents())
                with patch.object(server,"PUBLIC_ACCESS_IDS",frozenset({ident})):
                    self.assertIn(ident, server.public_documents())
                server.PUBLIC_DOCS.clear()
                reopened = worker.get_endpoint(ident)
                self.assertEqual(reopened.document.id, ident)
                self.assertEqual(reopened.read(), snapshot)
                state = master.state()
                state["thesis"][0]["body"] += "\n\nNew source.\n"
                self.assertEqual(master.save(state)[0], 200)
                reopened.compare_and_swap(rs.token(snapshot), local.read(), local.image)
                self.assertEqual(reopened.read(), local.read())
                with self.assertRaises(FileExistsError):
                    worker.create_replica(ident, "Duplicate paper", local.read(), native=True)
                self.assertEqual(worker.get_endpoint(ident).read(), local.read())

    def test_native_shared_history_uses_git_image_versions(self):
        import replica_worker as worker
        import replica_versions as rv
        with tempfile.TemporaryDirectory(prefix=".test-native-history-sync-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(root), "PAPEREDITER_HISTORY_DIR": str(root / "history")}), patch.object(worker, "ROOT", root / "replicas"), patch.object(server, "CONFIG", root / "settings.json"), patch.object(server, "PACKAGE", None), patch.object(server, "PUBLIC_DOCS", {}), patch.object(document, "ISOLATED_HISTORY", True):
                master = create_document(root / "master" / "main.tex", server.validate_document_state, server.example_content())
                local = rs.document_endpoint(master, root / "incoming", incoming_public=True)
                first = master.history.head()
                original_image = master.historical_asset(first, EXAMPLE_IMAGE)
                local.history_mark_start()
                with patch.object(worker, "cached_image", side_effect=lambda ident, digest: local.image(digest)):
                    remote = worker.create_replica("a"*32, "Test paper", local.read(), native=True)
                peer = remote.document
                coordinator = rs.Coordinator(root / "journal", server.validate_document_state)
                coordinator._save(master.id, {"status": "synced", "base": local.read()})
                self.assertTrue(coordinator.sync(master.id, local, remote)["history"]["done"])
                self.assertEqual(peer.history_list()["items"][0]["id"], first)
                self.assertEqual(peer.historical_asset(first, EXAMPLE_IMAGE), original_image)
                self.assertTrue(peer.history.imported_commit(first))
                self.assertFalse((peer.history.path / "paperediter-mirror.sqlite3").exists())
                stream = io.BytesIO()
                Image.new("RGB", (8, 8), "red").save(stream, format="PNG")
                updated_image = stream.getvalue()
                (master.filename.parent / "figures" / EXAMPLE_IMAGE).write_bytes(updated_image)
                master.scan()
                second = master.history.head()
                self.assertNotEqual(first, second)
                self.assertTrue(coordinator.sync(master.id, local, remote)["history"]["done"])
                self.assertEqual(master.history_list()["items"], peer.history_list()["items"])
                self.assertEqual(local.history_get([first,second]), remote.history_get([first,second]))
                self.assertEqual(peer.historical_asset(first, EXAMPLE_IMAGE), original_image)
                self.assertEqual(peer.historical_asset(second, EXAMPLE_IMAGE), updated_image)
                peer.tag(first, "Old image")
                self.assertTrue(coordinator.sync(master.id, local, remote)["history"]["done"])
                self.assertEqual(master.history.tags()[first]["name"], "Old image")
                self.assertEqual(peer.restore(first, peer.state()["revision"])[0], 200)
                self.assertEqual((peer.filename.parent / "figures" / EXAMPLE_IMAGE).read_bytes(), original_image)
                self.assertEqual(peer.historical_asset(second, EXAMPLE_IMAGE), updated_image)
                self.assertFalse(peer.history.worktree_dirty())

    def test_native_archive_host_git_roundtrip(self):
        import replica_versions as rv
        with tempfile.TemporaryDirectory(prefix=".test-native-host-archive-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(root), "PAPEREDITER_HISTORY_DIR": str(root / "history")}), patch.object(document, "ISOLATED_HISTORY", False):
                doc = create_document(root / "master" / "main.tex", server.validate_document_state, server.example_content())
                endpoint = rs.document_endpoint(doc, root / "resources", incoming_public=True)
                first = doc.history.head()
                archive_id = "b" * 40
                value = endpoint.history_get([first])[0]
                value["id"] = archive_id
                endpoint.history_put([value], lambda _, digest: endpoint.history_image(first, digest))
                legacy_id="c"*40
                legacy_value={**value,"id":legacy_id}
                endpoint.history_put([legacy_value],lambda _,digest:endpoint.history_image(first,digest),legacy=True)
                self.assertEqual(endpoint.history_get([legacy_id]),[legacy_value])
                self.assertEqual(endpoint.history_legacy_ids([archive_id,legacy_id]),[legacy_id])
                self.assertEqual(endpoint.history_get([archive_id]), [value])
                with self.assertRaises(ValueError):
                    doc.history.item(archive_id)
                mirror = rv.Mirror(doc.history)
                catalog = mirror.catalog()
                row = dict(catalog["pending"][-1], id=archive_id, parent=first)
                mirror.publish(catalog["stamp"], catalog["pending"] + [row])
                self.assertEqual(doc.historical_asset(archive_id, EXAMPLE_IMAGE), doc.historical_asset(first, EXAMPLE_IMAGE))
                self.assertTrue(doc.history.imported_commit(archive_id))
                subprocess.run([git_executable(), "-C", str(doc.filename.parent), "fsck", "--full"], check=True, capture_output=True)

    def test_native_cutover_preserves_identity_and_legacy_rollback(self):
        import replica_worker as worker
        with tempfile.TemporaryDirectory(prefix=".test-native-cutover-", dir=Path(__file__).parent) as tmp:
            root = Path(tmp)
            with patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(root),"PAPEREDITER_HISTORY_DIR":str(root/"history")}), patch.object(worker,"ROOT",root/"replicas"), patch.object(server,"CONFIG",root/"settings.json"), patch.object(server,"PACKAGE",None), patch.object(server,"PUBLIC_DOCS",{}), patch.object(server,"PUBLIC_ACCESS_IDS",frozenset()), patch.object(document,"ISOLATED_HISTORY",True):
                master=create_document(root/"master"/"main.tex",server.validate_document_state,server.example_content())
                local=rs.document_endpoint(master,root/"incoming",incoming_public=True)
                initial=local.read()
                old_id,new_id="a"*32,"b"*32
                with patch.object(worker,"cached_image",side_effect=lambda ident,digest:local.image(digest)):
                    old=worker.create_replica(old_id,"legacy.json",initial)
                    new=worker.create_replica(new_id,"Native",initial,native=True)
                old_path=old.document.filename
                old_history=old.document.history.path
                old_revision=worker.migration_status(old_id)["revision"]
                with self.assertRaises(rs.StaleReplica):worker.activate_native(old_id,new_id,"f"*64,rs.token(initial))
                with patch.object(server,"PUBLIC_ACCESS_IDS",frozenset({old_id})):
                    with self.assertRaises(ValueError):worker.activate_native(old_id,new_id,old_revision,rs.token(initial))
                self.assertTrue(worker.activate_native(old_id,new_id,old_revision,rs.token(initial))["ok"])
                self.assertTrue(worker.migration_status(old_id)["native"])
                self.assertEqual(worker.get_endpoint(old_id).read(),initial)
                self.assertNotIn(new_id,server.registered_documents())
                self.assertTrue(old_path.is_file())
                self.assertTrue(old_history.is_dir())
                self.assertTrue(worker.rollback_native(old_id,new_id)["ok"])
                self.assertFalse(worker.migration_status(old_id)["native"])
                self.assertEqual(worker.get_endpoint(old_id).document.filename,old_path)
                self.assertTrue(worker.abandon_native_candidate(new_id,rs.token(initial))["ok"])
                self.assertNotIn(new_id,server.registered_documents())
                self.assertTrue(new.document.filename.is_file())


if __name__ == "__main__":
    unittest.main()
