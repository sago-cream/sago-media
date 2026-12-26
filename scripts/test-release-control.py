import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).with_name("release-control.py")
spec = importlib.util.spec_from_file_location("release_control", path)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseControlTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.dir = self.root / "assets"
        self.dir.mkdir()
        (self.dir / "app.zip").write_bytes(b"tested signed bytes")
        self.candidate = {"schemaVersion": 1, "version": "1.2.3", "changesThroughSha": "a" * 40}
        self.sha = "b" * 40
        self.run = {"head_sha": self.sha, "head_branch": "v1.2.3"}
        self.manifest = {"schemaVersion": 1, "tag": "v1.2.3", "sourceSha": self.sha, "runId": "123", "runAttempt": "1", "candidate": self.candidate, "files": release.inventory(self.dir, ["app.zip"])}
        (self.dir / "manifest.json").write_text(json.dumps(self.manifest))
        self.notes = self.root / "notes.md"
        self.notes.write_text("Customer-facing notes")
        self.output = self.root / "output"

    def fake_cmd(self, *args):
        if args[:2] == ("git", "rev-parse"):
            return self.sha
        if args[:2] == ("git", "ls-remote"):
            return self.sha + "\trefs/tags/v1.2.3"
        if args[:3] == ("git", "merge-base", "--is-ancestor"):
            return ""
        if args[:3] == ("gh", "release", "view"):
            return json.dumps({"isDraft": True, "isPrerelease": False, "assets": [{"name": "app.zip"}]})
        if args[:3] == ("gh", "release", "download"):
            (Path(args[-1]) / "app.zip").write_bytes(b"tested signed bytes")
            return ""
        if args[:3] == ("gh", "release", "edit"):
            self.assertIn("--title", args)
            self.assertEqual(args[args.index("--title") + 1], "v1.2.3")
            return ""
        self.fail(str(args))

    def publish(self):
        with patch.object(release, "publish_image"), patch.object(release, "candidate", return_value=self.candidate), patch.object(release, "verify_run", return_value=self.run), patch.object(release, "asset_names", return_value=["app.zip"]), patch.object(release, "NOTES", self.notes), patch.object(release, "cmd", side_effect=self.fake_cmd) as command, patch.dict(os.environ, {"GITHUB_OUTPUT": str(self.output)}):
            release.publish("123", "1", self.dir)
            self.assertTrue(any(call.args[:3] == ("gh", "release", "edit") for call in command.call_args_list))

    def test_disabled_verified_releases_refuse_preparation_and_tagging(self):
        for command in (release.prepare, release.start):
            args = (None,) if command == release.prepare else ()
            with patch.object(release, "cmd", return_value="") as mock:
                with self.assertRaisesRegex(SystemExit, "not enabled"):
                    command(*args)
                mock.assert_called_once_with("gh", "variable", "get", "VERIFIED_RELEASES_ENABLED", "--json", "value", "--jq", ".value")

    def test_legacy_tag_publication_is_only_skipped_for_matching_candidate(self):
        workflow = (release.ROOT / ".github/workflows/release.yml").read_text()
        code = workflow.split("python3 - <<'PYTHON'\n", 1)[1].split("          PYTHON", 1)[0]
        code = "\n".join(line.removeprefix("          ") for line in code.splitlines())
        marker = self.root / "release" / "candidate.json"
        marker.parent.mkdir()
        for version, expected in [(None, "true"), ("1.2.3", "false"), ("1.2.2", "true")]:
            if version:
                marker.write_text(json.dumps({"version": version}))
            self.output.unlink(missing_ok=True)
            subprocess.run([sys.executable, "-c", code], cwd=self.root,
                           env={**os.environ, "GITHUB_OUTPUT": str(self.output), "GITHUB_REF_NAME": "v1.2.3"},
                           check=True, capture_output=True, text=True)
            self.assertEqual(self.output.read_text(), f"legacy={expected}\n")

    def test_publish_exact_bytes(self):
        self.publish()
        self.assertEqual(self.output.read_text(), "tag=v1.2.3\n")

    def test_changed_bytes_rejected(self):
        (self.dir / "app.zip").write_bytes(b"changed")
        with self.assertRaisesRegex(SystemExit, "checksum mismatch"):
            self.publish()

    def test_changed_candidate_rejected(self):
        self.candidate = {**self.candidate, "changesThroughSha": "c" * 40}
        with self.assertRaisesRegex(SystemExit, "provenance"):
            self.publish()

    def test_wrong_attempt_rejected(self):
        self.manifest["runAttempt"] = "2"
        (self.dir / "manifest.json").write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(SystemExit, "provenance"):
            self.publish()

    def test_image_promotion_rejects_unexpected_version(self):
        from types import SimpleNamespace
        digest = "sha256:" + "a" * 64
        other = "sha256:" + "b" * 64
        (self.dir / "image.json").write_text(json.dumps({"image": "ghcr.io/sago-cream/sago-media", "sourceSha": self.sha, "version": "1.2.3", "digest": digest}))
        def inspect(args, **kwargs):
            value = digest if "@" in args[-1] else other
            return SimpleNamespace(returncode=0, stdout=f"Digest: {value}\n", stderr="")
        with patch.object(release.subprocess, "run", side_effect=inspect), patch.object(release, "cmd") as command:
            with self.assertRaisesRegex(SystemExit, "different bytes"):
                release.publish_image(self.dir, "v1.2.3", self.sha)
            command.assert_not_called()

    def test_version_rejects_non_semver(self):
        for value in ["v1.2.3", "1.02.3", "1.2.3-beta"]:
            with self.assertRaises(SystemExit):
                release.version_tuple(value)


if __name__ == "__main__":
    unittest.main()
