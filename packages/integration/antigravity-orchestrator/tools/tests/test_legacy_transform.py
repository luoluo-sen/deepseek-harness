from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

from legacy_transform import sha256_tree, transform  # noqa: E402


class LegacyTransformTests(unittest.TestCase):
    def fixture(self, root: Path) -> None:
        (root / "runs" / "run-1").mkdir(parents=True)
        (root / "state.json").write_text(json.dumps({
            "accounts": [{
                "id": "a",
                "label": "A",
                "homeDir": "C:/private/home",
                "env": {"GEMINI_API_KEY": "hidden"},
                "access_token": "hidden",
            }],
            "settings": {"defaultAccountId": "a"},
            "recentRuns": [{
                "id": "run-1",
                "ownerSessionId": "session-1",
                "accountId": "a",
                "status": "failed",
                "taskLabel": "demo",
                "responsePreview": "usable",
            }],
        }), encoding="utf-8")
        (root / "runs" / "run-1" / "meta.json").write_text(json.dumps({
            "id": "run-1",
            "ownerSessionId": "session-1",
            "accountId": "a",
            "status": "failed",
            "taskLabel": "demo",
            "startedAt": "2026-08-23T00:00:00Z",
        }), encoding="utf-8")
        (root / "runs" / "run-1" / "run-ledger.ndjson").write_text(
            json.dumps({
                "kind": "lifecycle",
                "type": "started",
                "access_token": "hidden",
                "stateDelta": {"status": "running"},
            }) + "\n",
            encoding="utf-8",
        )

    def test_source_is_read_only_and_bundle_is_replay_checkpointed(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            self.fixture(source)
            before = sha256_tree(source)
            bundle = transform(source)
            after = sha256_tree(source)
            self.assertEqual(before, after)
            encoded = json.dumps(bundle)
            self.assertNotIn("C:/private/home", encoded)
            self.assertNotIn("hidden", encoded)
            self.assertNotIn("access_token", encoded)
            self.assertNotIn("GEMINI_API_KEY", encoded)
            self.assertEqual(bundle["accounts"][0]["authMode"], "keyring-single")
            self.assertEqual(bundle["settings"]["id"], "default")
            self.assertEqual(bundle["runs"][0]["eventSeq"], 2)
            self.assertEqual(bundle["runEvents"][0]["type"], "projection-checkpoint")
            self.assertEqual(bundle["runEvents"][0]["id"], "run-1:000000000001")
            self.assertEqual(bundle["runEvents"][1]["kind"], "diagnostic")

    def test_default_account_and_determinism_except_timestamps(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            (source / "state.json").write_text("{}", encoding="utf-8")
            first = transform(source)
            second = transform(source)
            self.assertEqual(first["accounts"][0]["id"], "default")
            self.assertEqual(first["settings"]["quotaMode"], "disabled")
            for bundle in (first, second):
                bundle.pop("generatedAt")
                bundle["settings"].pop("createdAt")
                bundle["settings"].pop("updatedAt")
                for account in bundle["accounts"]:
                    account.pop("createdAt")
                    account.pop("updatedAt")
            self.assertEqual(first, second)

    def test_artifacts_are_references_not_copies(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            artifact = source / "outside-result.txt"
            artifact.write_text("result", encoding="utf-8")
            (source / "state.json").write_text(json.dumps({
                "recentRuns": [{
                    "id": "run-a",
                    "ownerSessionId": "owner-a",
                    "status": "completed",
                    "taskLabel": "artifact",
                    "artifacts": [str(artifact)],
                }],
            }), encoding="utf-8")
            bundle = transform(source)
            self.assertEqual(bundle["artifacts"][0]["path"], str(artifact))
            self.assertEqual(bundle["artifacts"][0]["size"], 6)
            self.assertEqual(list(source.rglob("*.copy")), [])


if __name__ == "__main__":
    unittest.main()
