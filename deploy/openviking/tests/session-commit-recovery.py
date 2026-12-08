"""Run in the pinned image with no network, using a disposable data directory."""

import asyncio
import json
import os
import sys
from contextvars import ContextVar
from pathlib import Path
from tempfile import TemporaryDirectory


async def verify_recovery(scratch: Path, mode: str) -> None:
    workspace = scratch / "data"
    config = scratch / "ov.conf"
    config.write_text(json.dumps({
        "storage": {
            "workspace": str(workspace),
            "vectordb": {"name": "context", "backend": "local", "project": "default"},
            "agfs": {"backend": "local"},
        },
        "embedding": {"dense": {
            "provider": "openai", "model": "offline", "api_key": "synthetic-offline",
            "api_base": "http://127.0.0.1:9/v1", "dimension": 32,
        }},
        "vlm": {
            "provider": "openai", "model": "offline", "api_key": "synthetic-offline",
            "api_base": "http://127.0.0.1:9/v1",
        },
        "log": {"level": "WARNING"},
    }))
    os.environ["OPENVIKING_CONFIG_FILE"] = str(config)

    from openviking.message.part import TextPart
    from openviking.server.identity import RequestContext, Role
    from openviking.service.core import OpenVikingService
    from openviking.service.task_tracker import get_task_tracker
    from openviking.session.session import Session
    from openviking.storage.queuefs import get_queue_manager
    from openviking.storage.queuefs.session_commit_processor import SessionCommitProcessor
    from openviking.storage.viking_fs import VikingFS
    from openviking_cli.session.user_id import UserIdentifier

    session_id = "queue-recovery-generic" if mode == "generic" else "__delegate_knowledge_resource_reason__"
    failing_archives = {"archive_002"}
    if mode == "repeat":
        failing_archives.add("archive_003")
    if mode == "defer":
        failing_archives.clear()
    if mode in {"deadline", "deadline-after-write"}:
        failing_archives.clear()
        os.environ["OPENVIKING_DELEGATE_MEMORY_DEADLINE_SECONDS"] = "0.35"
    active_archive = ContextVar("active_archive", default=None)
    submissions_saved = asyncio.Event()
    predecessor_started = asyncio.Event()
    release_predecessor = asyncio.Event()
    cancellation_requested = asyncio.Event()
    faults = set()
    replayed_archives = []
    original_process = SessionCommitProcessor._process
    original_read = VikingFS.read_file
    original_prepare = Session._prepare_phase2_archive_messages
    original_resume = Session.resume_queued_commit

    async def track_archive(self, message, ctx):
        token = active_archive.set((message.session_id, message.archive_uri.rsplit("/", 1)[-1]))
        try:
            if mode == "defer" and active_archive.get() == (session_id, "archive_002"):
                predecessor_started.set()
                await release_predecessor.wait()
            result = await original_process(self, message, ctx)
            if mode == "interrupt" and active_archive.get() == (session_id, "archive_002"):
                assert result is not None
                await submissions_saved.wait()
                # The service loop has recorded the outcome. The queue thread has not ACKed it.
                os._exit(87)
            return result
        finally:
            active_archive.reset(token)

    async def inject_empty_json(self, uri, *args, **kwargs):
        active = active_archive.get()
        if (
            active is not None
            and active[0] == session_id
            and active[1] in failing_archives
            and active[1] not in faults
            and uri.endswith(f"/sessions/{session_id}/.meta.json")
        ):
            faults.add(active[1])
            return ""
        return await original_read(self, uri, *args, **kwargs)

    async def track_extraction_input(self, uri, messages):
        prepared = await original_prepare(self, uri, messages)
        follower_archive = "archive_004" if mode == "repeat" else "archive_003"
        if self.session_id == session_id and uri.endswith(f"/{follower_archive}"):
            replayed_archives.extend(prepared[3])
        return prepared

    SessionCommitProcessor._process = track_archive
    VikingFS.read_file = inject_empty_json
    Session._prepare_phase2_archive_messages = track_extraction_input

    if mode in {"deadline", "deadline-after-write"}:
        async def hang_in_extraction(self, message):
            if self.session_id != session_id or not message.archive_uri.endswith("/archive_002"):
                await original_resume(self, message)
                return
            if mode == "deadline-after-write":
                from openviking.delegate_memory_execution import record_resource_memory_write
                await record_resource_memory_write.get()()
            predecessor_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancellation_requested.set()
                await release_predecessor.wait()
                raise

        Session.resume_queued_commit = hang_in_extraction

    user = UserIdentifier("queue-recovery-test", "synthetic-owner")
    ctx = RequestContext(user=user, role=Role.USER)
    service = OpenVikingService(user=user)
    await service.initialize()
    tracker = get_task_tracker()
    queue = get_queue_manager().get_queue("SessionCommit")
    identity = {"account_id": user.account_id, "user_id": user.user_id}

    async def submit(target, note):
        session = await service.sessions.get(target, ctx, auto_create=True)
        await session.add_messages_async([{"role": "user", "parts": [TextPart(text=note)]}])
        result = await session.commit_async(keep_recent_count=0, memory_policy={
            "self": {"enabled": False},
            "peer": {"enabled": False},
            "working_memory": {"enabled": False},
            "memory_types": [],
        })
        assert result["status"] == "accepted", result
        return result

    if mode in {"deadline", "deadline-after-write"}:
        control = await submit(session_id, "Healthy predecessor.")
        assert (await tracker.wait(control["task_id"], **identity, timeout=5)).status.value == "completed"
        blocked = await submit(session_id, "Synthetic model request with no response.")
        try:
            async with asyncio.timeout(4):
                await predecessor_started.wait()
                await cancellation_requested.wait()
        except TimeoutError:
            release_predecessor.set()
            raise AssertionError("The provider did not request cancellation at the deadline") from None
        unresolved = await tracker.get(blocked["task_id"], **identity)
        assert unresolved.stage == "delegate_memory_stopping" and unresolved.status.value in {"pending", "running"}
        followers = [await submit(session_id, f"Sibling archive {i}.") for i in range(4)]
        independent = await submit("deadline-independent", "This independent session can finish.")
        try:
            separate = await tracker.wait(independent["task_id"], **identity, timeout=5)
            assert separate.status.value == "completed"
            unresolved = await tracker.get(blocked["task_id"], **identity)
            assert unresolved.stage == "delegate_memory_stopping"
        finally:
            release_predecessor.set()
        terminal = await tracker.wait(blocked["task_id"], **identity, timeout=7)
        assert terminal.status.value == "failed" and "timed out" in terminal.error
        failed_archive = next(workspace.rglob("archive_002"))
        assert (failed_archive / ".delegate-memory-write-started").is_file() == (mode == "deadline-after-write")
        for follower in followers:
            assert (await tracker.wait(follower["task_id"], **identity, timeout=5)).status.value == "completed"
        print(json.dumps({"result": "Session commit recovery passed", "mode": mode, "timeoutTask": terminal.task_id}), flush=True)
        return

    if mode == "defer":
        await submit(session_id, "Healthy predecessor.")
        blocked = await submit(session_id, "Hold the second archive open.")
        async with asyncio.timeout(5):
            await predecessor_started.wait()
        followers = [await submit(session_id, f"Queued archive {number}.") for number in range(3, 9)]
        independent = await submit("queue-recovery-independent", "Independent session submission.")
        try:
            result = await tracker.wait(independent["task_id"], **identity, timeout=4)
        except TimeoutError:
            raise AssertionError("Same-session dependencies starved an independent session") from None
        finally:
            release_predecessor.set()
        assert result.status.value == "completed", result
        for item in (blocked, *followers):
            result = await tracker.wait(item["task_id"], **identity, timeout=8)
            assert result.status.value == "completed", result
        print(f"Session commit recovery passed: independent task {independent['task_id']} progressed", flush=True)
        return

    tasks_file = scratch / "test-tasks.json"
    if mode == "restart":
        failed, subsequent, independent = json.loads(tasks_file.read_text())
    else:
        healthy = await submit(session_id, "Healthy predecessor.")
        initial = await tracker.wait(healthy["task_id"], **identity, timeout=8)
        assert initial.status.value == "completed", initial
        failed = await submit(session_id, "Synthetic metadata failure.")
        repeated = await submit(session_id, "Synthetic repeated metadata failure.") if mode == "repeat" else None
        subsequent = await submit(session_id, "Subsequent same-session submission.")
        independent = await submit("queue-recovery-independent", "Independent session submission.")
        if mode == "interrupt":
            tasks_file.write_text(json.dumps([failed, subsequent, independent]))
            submissions_saved.set()

    try:
        terminal = await tracker.wait(failed["task_id"], **identity, timeout=5)
    except TimeoutError:
        observed = await tracker.get(failed["task_id"], **identity)
        raise AssertionError(f"JSON failure remained {observed.status.value}") from None
    if mode == "repeat":
        repeat_result = await tracker.wait(repeated["task_id"], **identity, timeout=5)
        assert repeat_result.status.value == "failed" and repeat_result.error, repeat_result
    assert faults == (set() if mode == "restart" else failing_archives), faults
    assert terminal.status.value == "failed" and terminal.error, terminal

    archives = list(workspace.rglob("archive_002"))
    assert len(archives) == 1, archives
    archive = archives[0]
    assert (archive / ".failed.json").is_file()
    assert (archive / "messages.jsonl").is_file()
    for item in (subsequent, independent):
        result = await tracker.wait(item["task_id"], **identity, timeout=8)
        assert result.status.value == "completed", result
    expected_replay = ["archive_002"] if mode == "generic" else []
    assert replayed_archives == expected_replay, replayed_archives
    async with asyncio.timeout(2):
        while await queue.snapshot():
            await asyncio.sleep(0.05)
    print(json.dumps({
        "result": "Session commit recovery passed",
        "mode": mode,
        "failedTaskId": failed["task_id"],
        "sameSessionSuccessTaskId": subsequent["task_id"],
        "independentSuccessTaskId": independent["task_id"],
        "replayedArchives": replayed_archives,
    }), flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 3:
        directory, run_mode = sys.argv[1:]
        assert run_mode in {"interrupt", "restart"}
        asyncio.run(asyncio.wait_for(verify_recovery(Path(directory), run_mode), timeout=30))
    else:
        run_mode = sys.argv[1] if len(sys.argv) == 2 else "regular"
        assert run_mode in {"regular", "repeat", "generic", "defer", "deadline", "deadline-after-write"}
        with TemporaryDirectory(prefix="openviking-session-commit-test-") as temporary:
            asyncio.run(asyncio.wait_for(verify_recovery(Path(temporary), run_mode), timeout=30))
