"""Bound derived metadata to Delegate's separately searchable resource roots.

The normal OpenViking DAG still writes L0/L1 and vectors for each directory
and L2 from the full leaf content. No generated text or vector crosses roots.
"""
from __future__ import annotations
import os
import re

_SEGMENT = r"(?!\.{1,2}(?:/|$))[a-z0-9._-]+"
_INDEX = re.compile(
    rf"viking://resources/delegate/(workspaces|reps)/({_SEGMENT})/knowledge/{_SEGMENT}\.md"
)
_PUBLIC = re.compile(
    rf"viking://resources/delegate/reps/({_SEGMENT})/versions/{_SEGMENT}/(knowledge|identity|faq|materials|policies)"
)


def scoped_directory(account: str, user: str, uri: str) -> bool:
    if account != "delegate" or os.getenv("OPENVIKING_DELEGATE_COMPACT_KNOWLEDGE", "1") != "1":
        return False
    public = _PUBLIC.fullmatch(uri)
    if public:
        return user == "rep-" + public[1]
    index = _INDEX.fullmatch(uri)
    return bool(index and user.startswith("owner-") and (
        index[1] == "reps" or user == "owner-" + index[2]
    ))


def compact_summary(text: str) -> str | None:
    # Preserve all facts for small leaves. Never turn source line breaks into
    # synthetic file headings in the incremental overview parser.
    if len(text.encode("utf-8")) > 4096:
        return None
    return " ".join(text.split()) or None


def directory_overview(files: list[dict], children: list[dict]) -> str | None:
    if not files or children or len(files) > 64:
        return None
    entries = []
    for file in files:
        name = file["name"]
        summary = " ".join(file["summary"].split())
        if not summary or not re.fullmatch(r"[a-zA-Z0-9._-]+\.md", name):
            return None
        entries.append((name, summary))
    entries.sort()
    # The provider enforces the configured overview and abstract size limits.
    brief = " ".join(f"{name}: {summary[:128]}" for name, summary in entries)
    return "# Knowledge\n\n" + brief + "\n\n## Files\n" + "\n".join(
        f"### {name}\n{summary}" for name, summary in entries
    )
