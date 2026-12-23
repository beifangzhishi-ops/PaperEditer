from pathlib import Path
from contextlib import redirect_stdout
import io
import json
import tempfile
import unittest
from unittest.mock import patch

from git_replica import Coordinator, Repository, create_replica


class GitReplicaTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix=".test-replica-", dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        source = self.root / "master"
        source.mkdir()
        self.master = Repository(source)
        self.master.command("init", "--initial-branch=main")
        self.write(self.master, "main.tex", "base")
        self.write(self.master, "other.tex", "base")
        self.initial = self.commit(self.master, "Initial", "Original")
        self.replica = create_replica(self.master, self.root / "account")
        self.coordinator = Coordinator()

    def write(self, repo, path, data):
        (repo.root / path).write_bytes(data.encode("utf-8"))

    def commit(self, repo, message, author):
        repo.command("add", "-A")
        repo.command("-c", "user.name=" + author, "commit",
                     "--author=" + author + " <test@example.invalid>", "-m", message)
        return repo.version().commit

    def test_local_attachments_do_not_block_sync(self):
        folder = self.replica.root / "attachments"
        folder.mkdir()
        original = folder / ("a" * 64 + ".bin")
        original.write_bytes(b"local")
        self.assertTrue(self.replica.clean())
        self.write(self.master, "main.tex", "updated")
        self.commit(self.master, "Update", "Agent")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["status"], "synced")
        self.assertEqual(original.read_bytes(), b"local")
        self.assertFalse((self.master.root / "attachments").exists())
        self.replica.command("add", "attachments")
        self.assertFalse(self.replica.clean())

    def test_separate_commits_and_bidirectional_merge(self):
        self.write(self.master, "main.tex", "AI")
        a = self.commit(self.master, "Agent changes", "Agent")
        self.write(self.replica, "other.tex", "human")
        b = self.commit(self.replica, "Human changes", "Human")
        result = self.coordinator.sync(self.master, self.replica)
        self.assertEqual(result["status"], "synced")
        self.assertEqual(self.master.version().commit, self.replica.version().commit)
        self.assertEqual(self.master.output("show", "-s", "--format=%P", "HEAD"), a + " " + b)
        self.assertEqual(self.master.output("show", "-s", "--format=%an", a), "Agent")
        self.assertEqual(self.master.output("show", "-s", "--format=%an", b), "Human")
        self.assertEqual((self.replica.root / "main.tex").read_text(), "AI")
        self.assertEqual((self.master.root / "other.tex").read_text(), "human")
        self.write(self.replica, "other.tex", "second")
        second = self.commit(self.replica, "Second change", "Human")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["head"], second)
        self.assertEqual(self.master.version().commit, second)
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["status"], "synced")

    def test_independent_image_changes_need_no_registry_merge(self):
        folder=self.master.root/"figures"
        folder.mkdir()
        (folder/"q2.png").write_bytes(b"q2")
        self.commit(self.master,"Base image","Agent")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        (folder/"q2.png").unlink()
        (folder/"q1.png").write_bytes(b"q1")
        self.commit(self.master,"Replace image","Agent")
        (self.replica.root/"figures"/"new.png").write_bytes(b"new")
        self.commit(self.replica,"Add independent image","Human")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        self.assertEqual(sorted(p.name for p in folder.iterdir()),["new.png","q1.png"])
        self.assertFalse((self.master.root/"metadata/resources.tex").exists())

    def test_dirty_master_never_staged_or_committed(self):
        self.write(self.master, "main.tex", "AI uncommitted")
        self.write(self.replica, "other.tex", "human")
        self.commit(self.replica, "Human", "Human")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["status"], "waiting")
        self.assertEqual(self.master.version().commit, self.initial)
        self.assertEqual((self.master.root / "main.tex").read_text(), "AI uncommitted")
        self.assertEqual(self.master.output("diff", "--cached", "--name-only"), "")
        self.master.command("add", "main.tex")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["status"], "waiting")
        self.assertEqual(self.master.output("diff", "--cached", "--name-only"), "main.tex")
        self.commit(self.master, "AI", "Agent")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["status"], "synced")

    def test_conflict_leaves_both_versions(self):
        self.write(self.master, "main.tex", "AI")
        a = self.commit(self.master, "AI", "Agent")
        self.write(self.replica, "main.tex", "human")
        b = self.commit(self.replica, "Human", "Human")
        result = self.coordinator.sync(self.master, self.replica)
        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result["versions"], [a, b])
        self.assertEqual(self.master.version().commit, a)
        self.assertEqual(self.replica.version().commit, b)
        self.assertTrue(self.master.clean() and self.replica.clean())
        self.assertEqual((self.replica.root / "main.tex").read_text(), "human")
        self.assertEqual([c["key"] for c in result["conflicts"]], ["main.tex"])
        self.assertEqual(result["conflicts"][0]["local"], "AI")
        self.assertEqual(result["conflicts"][0]["remote"], "human")
        self.assertEqual(self.coordinator.sync(self.master,self.replica,
                         choices={"main.tex":"remote"},expected=["old","old"])["status"],"waiting")
        resolved=self.coordinator.sync(self.master,self.replica,choices={"main.tex":"remote"},
                                       expected=result["versions"])
        self.assertEqual(resolved["status"],"synced")
        self.assertEqual((self.master.root/"main.tex").read_text(),"human")
        self.assertEqual(self.master.output("show","-s","--format=%P","HEAD"),a+" "+b)

    def test_new_edit_during_merge_preparation(self):
        self.write(self.replica, "other.tex", "human")
        b = self.commit(self.replica, "Human", "Human")
        from unittest.mock import patch
        merge=self.coordinator.prepare_merge
        def concurrent_edit(*args):
            result=merge(*args)
            self.write(self.replica, "main.tex", "new edit")
            return result
        with patch.object(self.coordinator,"prepare_merge",side_effect=concurrent_edit):
            result = self.coordinator.sync(self.master, self.replica)
        self.assertEqual(result["status"], "waiting")
        self.assertEqual(self.master.version().commit, self.initial)
        self.assertEqual(self.replica.version().commit, b)
        self.assertEqual((self.replica.root / "main.tex").read_text(), "new edit")
        c = self.commit(self.replica, "New edit", "Human")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["head"], c)

    def test_source_does_not_need_to_parse_for_git_sync(self):
        self.write(self.replica, "main.tex", "invalid source")
        b = self.commit(self.replica, "Human", "Human")
        result = self.coordinator.sync(self.master, self.replica)
        self.assertEqual(result["status"], "synced")
        self.assertEqual(self.master.version().commit, b)
        self.assertEqual(self.replica.version().commit, b)

    def test_partial_update_is_retryable(self):
        self.write(self.replica, "other.tex", "human")
        self.commit(self.replica, "Human", "Human")
        from unittest.mock import patch
        with patch.object(self.replica, "advance", return_value=False):
            result = self.coordinator.sync(self.master, self.replica)
        self.assertEqual(result["status"], "waiting")
        self.write(self.replica, "main.tex", "more")
        c = self.commit(self.replica, "More", "Human")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["head"], c)
        self.assertEqual(self.master.version().commit, c)

    def test_sync_profile_reports_phases_and_git_calls(self):
        self.write(self.replica, "other.tex", "human")
        self.commit(self.replica, "Human", "Human")
        output = io.StringIO()
        with redirect_stdout(output):
            result = self.coordinator.sync(self.master, self.replica, document_id="test-doc")
        self.assertEqual(result["status"], "synced")
        profile = json.loads(output.getvalue().split("Git replica sync profile: ", 1)[1])
        self.assertEqual(profile["document"], "test-doc")
        self.assertEqual(profile["status"], "synced")
        phases = profile["phases_ms"]
        for phase in ("initial_readiness", "fetch_from_master", "prepare_merge",
                      "fetch_from_account", "advance_master", "editor_lock_wait",
                      "advance_account", "adopt_projection"):
            self.assertIn(phase, phases)
        self.assertNotIn("petex_check", phases)
        self.assertAlmostEqual(sum(phases.values()), profile["total_ms"], delta=1)
        self.assertGreaterEqual(profile["git_commands"]["status"]["count"], 1)
        self.assertLessEqual(profile["git_commands"]["status"]["count"],4)
        self.assertIn("dulwich.ancestor",profile["git_commands"])
        self.assertNotIn("merge-base",profile["git_commands"])
        self.assertGreaterEqual(profile["git_commands"]["dulwich.version"]["count"], 1)
        self.assertNotIn("dulwich.status", profile["git_commands"])
        self.assertEqual(profile["git_commands"]["fetch.cached"]["count"], 1)
        self.assertEqual(profile["git_commands"]["dulwich.fetch"]["count"], 1)
        self.assertNotIn("fetch", profile["git_commands"])
        self.assertNotIn(str(self.root), output.getvalue())

    def test_dulwich_version_reads_live_and_packed_refs(self):
        with patch.object(self.master, "command", side_effect=AssertionError("native Git query")):
            self.assertEqual(self.master.version().commit, self.initial)
        self.master.command("pack-refs", "--all")
        self.write(self.master, "other.tex", "agent edit")
        second = self.commit(self.master, "Agent change", "Agent")
        with patch.object(self.master, "command", side_effect=AssertionError("native Git query")):
            self.assertEqual(self.master.version().commit, second)
        self.master.command("switch", "-c", "new-branch")
        self.assertEqual(self.master.version().ref, "refs/heads/new-branch")

    def test_native_status_detects_local_changes(self):
        self.write(self.master, "other.tex", "dirty")
        self.assertFalse(self.master.clean())
        self.master.command("add", "-A")
        self.assertFalse(self.master.clean())
        self.commit(self.master, "Agent edit", "Agent")
        self.write(self.master, "untracked.tex", "new")
        self.assertFalse(self.master.clean())

    def test_incremental_object_transfer_preserves_refs_and_history(self):
        # A real packed common history must not be expanded or copied again.
        self.master.command("gc", "--quiet")
        self.replica.command("gc", "--quiet")
        for repo in (self.master,self.replica):
            repo.command("multi-pack-index","write")
            self.assertTrue((repo.root/".git/objects/pack/multi-pack-index").is_file())
        self.write(self.replica, "other.tex", "human")
        first = self.commit(self.replica, "Human", "Human")
        self.write(self.replica, "new.tex", "new")
        second = self.commit(self.replica, "More", "Human")
        version = self.replica.version()
        with patch.object(self.master, "command", side_effect=AssertionError("native fetch")):
            self.master.fetch(self.replica, version)
            self.assertEqual(self.master._copy_objects(self.replica, second), 0)
        self.assertEqual(self.master.version().commit, self.initial)
        self.assertEqual(self.master.output("show", second+":new.tex"), "new")
        self.assertEqual(self.master.output("show", first+":other.tex"), "human")
        self.assertTrue(self.master.clean())
        self.master.command("fsck", "--full")
        self.assertEqual(self.coordinator.sync(self.master, self.replica)["head"], second)

    def test_native_fetch_fallback(self):
        self.write(self.replica, "other.tex", "human")
        self.commit(self.replica, "Human", "Human")
        with patch.object(self.master, "_copy_objects", return_value=None):
            self.master.fetch(self.replica, self.replica.version())
        self.assertEqual(self.master.version().commit, self.initial)
        self.assertEqual(self.master.output("show", self.replica.version().commit+":other.tex"), "human")
        self.master.command("fsck", "--full")

    def test_rendered_conflict_cached_until_version_changes(self):
        import tex_document as tex
        path="sections/sec-example.tex"
        for repo in (self.master,self.replica):
            (repo.root/"sections").mkdir()
        def section(repo,body):
            self.write(repo,path,tex.encode_section(dict(id="sec:example",title="Method",level=1,body=body)))
        section(self.master,"Original text.\n")
        self.commit(self.master,"Base section","Agent")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        section(self.master,"Shared text with $x^2$.\n")
        self.commit(self.master,"Shared","Agent")
        section(self.replica,"Account text with $y^2$.\n")
        self.commit(self.replica,"Account","Human")
        cache={}
        coordinator=Coordinator(conflict_cache=cache)
        result=coordinator.sync(self.master,self.replica)
        self.assertEqual(result["status"],"conflict")
        conflict=result["conflicts"][0]
        self.assertEqual(conflict["label"],"Method")
        self.assertEqual(conflict["rendered"]["local"]["body"],"Shared text with $x^2$.\n")
        self.assertEqual(conflict["rendered"]["remote"]["body"],"Account text with $y^2$.\n")
        self.assertEqual(conflict["rendered"]["base"]["body"],"Original text.\n")
        with patch.object(self.replica,"fetch",side_effect=AssertionError("repeated conflict fetch")):
            self.assertEqual(coordinator.sync(self.master,self.replica,preview=True),result)
        section(self.replica,"Revised account.\n")
        self.commit(self.replica,"Revised","Human")
        changed=coordinator.sync(self.master,self.replica)
        self.assertNotEqual(changed["versions"],result["versions"])
        self.assertEqual(changed["conflicts"][0]["rendered"]["remote"]["body"],"Revised account.\n")
        self.assertEqual(coordinator.sync(self.master,self.replica,choices={path:"remote"},expected=changed["versions"])["status"],"synced")
        self.assertEqual(tex.decode_section((self.master.root/path).read_text(encoding="utf-8")).body,"Revised account.\n")

    def test_resource_conflict_renders_registrations(self):
        from tex_storage import resource_records
        path="metadata/resources.tex"
        for repo in (self.master,self.replica):
            (repo.root/"metadata").mkdir()
        def resources(repo,names):
            self.write(repo,path,resource_records(dict.fromkeys(names)).decode("utf-8"))
        resources(self.master,["common.png"])
        self.commit(self.master,"Base resources","Agent")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        resources(self.master,["common.png","shared.png"])
        self.commit(self.master,"Shared resources","Agent")
        resources(self.replica,["common.png","user.png"])
        self.commit(self.replica,"Account resources","Human")
        result=self.coordinator.sync(self.master,self.replica)
        self.assertEqual(result["status"],"conflict")
        conflict=result["conflicts"][0]
        self.assertEqual(conflict["label"],"图片资源登记")
        for side,names in (("local",["common.png","shared.png"]),("remote",["common.png","user.png"]),("base",["common.png"])):
            self.assertEqual(conflict["rendered"][side]["entries"],[{"name":name,"path":"figures/"+name} for name in names])

    def test_conflict_preview_and_resolution_preserve_independent_hunks(self):
        import tex_document as tex
        path="sections/sec-example.tex"
        for repo in (self.master,self.replica):
            (repo.root/"sections").mkdir()
        def source(repo,start,conflict,end):
            paragraphs=[start,*["Stable before "+str(i) for i in range(7)],conflict,
                        *["Stable after "+str(i) for i in range(7)],end]
            self.write(repo,path,tex.encode_section(dict(id="sec:example",title="Method",level=1,
                                                        body="\n\n".join(paragraphs)+"\n")))
        source(self.master,"First.","Original.","Last.")
        self.commit(self.master,"Base","Agent")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        source(self.master,"Independent shared edit.","Shared conflict $x^2$.","Last.")
        a=self.commit(self.master,"Shared","Agent")
        source(self.replica,"First.","Account conflict $y^2$.","Independent account edit.")
        b=self.commit(self.replica,"Account","Human")
        preview=self.coordinator.sync(self.master,self.replica,preview=True)
        c=preview["conflicts"][0]
        self.assertEqual(c["resolutionMode"],"hunks")
        for side,expected in (("local","Shared conflict $x^2$."),("remote","Account conflict $y^2$.")):
            body=c["resolutions"][side]["body"]
            self.assertIn(expected,body)
            self.assertIn("Independent shared edit.",body)
            self.assertIn("Independent account edit.",body)
        choices={path:"remote"}
        checked=self.coordinator.sync(self.master,self.replica,choices=choices,expected=preview["versions"],preview=True)
        self.assertEqual(checked["status"],"ready")
        self.assertEqual(checked["resolved"][path]["body"],c["resolutions"]["remote"]["body"])
        self.assertEqual([self.master.version().commit,self.replica.version().commit],[a,b])
        applied=self.coordinator.sync(self.master,self.replica,choices=choices,expected=preview["versions"])
        self.assertEqual(applied["status"],"synced")
        self.assertEqual(tex.decode_section((self.master.root/path).read_text(encoding="utf-8")).body,
                         checked["resolved"][path]["body"])

    def test_binary_conflict_uses_exact_historical_image(self):
        import base64
        from PIL import Image
        path="figures/test.png"
        for repo in (self.master,self.replica):
            (repo.root/"figures").mkdir()
        def picture(repo,color):
            Image.new("RGB",(24,24),color).save(repo.root/path)
        picture(self.master,"red")
        self.commit(self.master,"Base image","Agent")
        self.assertEqual(self.coordinator.sync(self.master,self.replica)["status"],"synced")
        picture(self.master,"blue")
        self.commit(self.master,"Shared image","Agent")
        picture(self.replica,"green")
        self.commit(self.replica,"Account image","Human")
        preview=self.coordinator.sync(self.master,self.replica,preview=True)
        c=preview["conflicts"][0]
        self.assertEqual(c["resolutionMode"],"file")
        identities=set()
        for side,color in (("base",(255,0,0)),("local",(0,0,255)),("remote",(0,128,0))):
            image=c["rendered"][side]["image"]
            identities.add(image["identity"])
            raw=base64.b64decode(image["preview"].split(",",1)[1])
            with Image.open(io.BytesIO(raw)) as img:
                self.assertEqual(img.convert("RGB").getpixel((0,0)),color)
        self.assertEqual(len(identities),3)
        checked=self.coordinator.sync(self.master,self.replica,choices={path:"remote"},expected=preview["versions"],preview=True)
        self.assertEqual(checked["status"],"ready")
        self.assertEqual(checked["resolved"][path]["image"],c["rendered"]["remote"]["image"])


if __name__ == "__main__":
    unittest.main()
