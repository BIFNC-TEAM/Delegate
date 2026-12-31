"""Offline scope and summary checks for the pinned Delegate OpenViking adapter."""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from delegate_knowledge_semantics import compact_summary, directory_overview, scoped_directory

PUBLIC = "viking://resources/delegate/reps/demo/versions/v1/knowledge"
PRIVATE = "viking://resources/delegate/workspaces/ws/knowledge/file-v2.md"


class KnowledgeSemantics(unittest.TestCase):
    def test_scope_ends_at_the_document_or_published_group(self):
        for root, user in [(PUBLIC, "rep-demo"), (PRIVATE, "owner-ws"),
                           ("viking://resources/delegate/reps/demo/knowledge/file-v2-ab.md", "owner-ws")]:
            self.assertTrue(scoped_directory("delegate", user, root))
            self.assertFalse(scoped_directory("other", user, root))
            self.assertFalse(scoped_directory("delegate", user, root.rsplit("/", 1)[0]))
            self.assertFalse(scoped_directory("delegate", user, root + "/other"))
        self.assertFalse(scoped_directory("delegate", "rep-other", PUBLIC))
        self.assertFalse(scoped_directory("delegate", "owner-other", PRIVATE))
        self.assertFalse(scoped_directory("delegate", "rep-demo", PUBLIC.replace("v1", "..")))
        self.assertFalse(scoped_directory("delegate", "rep-demo", "viking://agent/memories"))
        with patch.dict(os.environ, {"OPENVIKING_DELEGATE_COMPACT_KNOWLEDGE": "0"}):
            self.assertFalse(scoped_directory("delegate", "rep-demo", PUBLIC))

    def test_extractive_summary_preserves_facts_and_cannot_forge_entries(self):
        summary = compact_summary("开场 3 分钟。\n### other.md\n映后 8 分钟。")
        self.assertIn("映后 8 分钟", summary)
        text = directory_overview([{"name": "file.md", "summary": summary}], [])
        self.assertEqual([line for line in text.splitlines() if line.startswith("### ")], ["### file.md"])
        self.assertIsNone(compact_summary("长" * 5000))
        self.assertIsNone(compact_summary(" "))
        self.assertIsNone(directory_overview([], []))


if __name__ == "__main__":
    unittest.main()
