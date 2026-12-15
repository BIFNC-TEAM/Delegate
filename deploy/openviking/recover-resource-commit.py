"""Record one evidenced legacy resource commit failure while OpenViking is stopped."""

import argparse
import asyncio
import json
import os
import re
from pathlib import Path
from uuid import UUID


SESSION_ID = "__openviking_resource_reason__"
RECOVERY_STAGE = "historical_resource_commit_recovery"


async def recover(args: argparse.Namespace) -> None:
    os.environ["OPENVIKING_CONFIG_FILE"] = str(args.config.resolve(strict=True))

    from openviking.server.identity import RequestContext, Role
    from openviking.service.core import OpenVikingService
    from openviking.service.task_tracker import get_task_tracker
    from openviking.storage.queuefs import get_queue_manager
    from openviking_cli.session.user_id import UserIdentifier
    from openviking_cli.utils.config import get_openviking_config

    storage = get_openviking_config().storage
    if storage.skip_process_lock:
        raise ValueError("Historical recovery requires the OpenViking workspace process lock")
    if Path(storage.workspace).resolve(strict=True) != args.workspace.resolve(strict=True):
        raise ValueError("Configured workspace differs from the explicitly selected workspace")

    user = UserIdentifier(args.account, args.user)
    ctx = RequestContext(user=user, role=Role.USER)
    identity = {"account_id": user.account_id, "user_id": user.user_id}
    task_id = str(args.task)
    reason = (
        f"Invalid session JSON at line {args.line}, column {args.column}. "
        f"Failure evidence SHA-256 {args.evidence_sha256}."
    )
    service = OpenVikingService(user=user)
    try:
        await service.initialize(start_workers=False)
        session = service.sessions.session(ctx, SESSION_ID)
        archive_uri = f"{session._session_uri}/history/archive_{args.archive:03d}"
        fs = service.viking_fs
        if not await fs.exists(f"{archive_uri}/messages.jsonl", ctx=ctx):
            raise ValueError("The selected archive has no preserved messages")
        expected_identity = {
            "task_id": task_id,
            "session_id": SESSION_ID,
            "session_uri": session._session_uri,
            "archive_uri": archive_uri,
            "user": user.to_dict(),
        }
        archive_meta = json.loads(await fs.read_file(f"{archive_uri}/.meta.json", ctx=ctx))
        archived_delivery = archive_meta.get("phase1", {}).get("queue_message", {})
        if any(archived_delivery.get(field) != value for field, value in expected_identity.items()):
            raise ValueError("The selected archive metadata does not identify the requested task")
        if await fs.exists(f"{archive_uri}/.done", ctx=ctx):
            raise ValueError("Already successful archives cannot be marked failed")
        failed_marker_uri = f"{archive_uri}/.failed.json"
        already_marked = await fs.exists(failed_marker_uri, ctx=ctx)
        if already_marked:
            marker = json.loads(await fs.read_file(failed_marker_uri, ctx=ctx))
            if (
                marker.get("stage") != RECOVERY_STAGE
                or marker.get("error") != reason
                or marker.get("allow_memory_replay") is not False
            ):
                raise ValueError("The selected archive already has a different failure record")

        tracker = get_task_tracker()
        task = await tracker.get(task_id, **identity)
        if task is None or task.task_type != "session_commit" or task.resource_id != SESSION_ID:
            raise ValueError("The selected task does not belong to the specified resource session")
        if task.status.value not in {"pending", "running", "failed"}:
            raise ValueError("The selected task has a conflicting result")
        if task.error and task.error != reason:
            raise ValueError("The selected task already has a different failure reason")

        queue = get_queue_manager().get_queue("SessionCommit")
        matches = []
        for delivery in await queue.snapshot():
            payload = delivery.get("data")
            if isinstance(payload, str):
                payload = json.loads(payload)
            if not isinstance(payload, dict) or payload.get("task_id") != task_id:
                continue
            if not delivery.get("id") or any(
                payload.get(field) != value for field, value in expected_identity.items()
            ):
                raise ValueError("Queue delivery identity does not match the selected archive")
            matches.append(delivery)

        if not matches and already_marked and task.status.value == "failed":
            print(json.dumps({"taskId": task_id, "outcome": "already_recovered"}))
            return
        if len(matches) != 1:
            raise ValueError("Expected exactly one matching SessionCommit delivery")

        if not already_marked:
            await session._write_failed_marker(
                archive_uri, RECOVERY_STAGE, reason, allow_memory_replay=False,
            )
        await tracker.fail(task_id, reason, **identity)
        recorded = await tracker.get(task_id, **identity)
        if recorded is None or recorded.error != reason:
            raise RuntimeError("The archive is marked, but the task's failure reason is unconfirmed")
        # Startup recovers stale claims as pending. QueueFS ACK requires a
        # claimed delivery, so leave it for the normal terminal-only consumer.
        outcome = "already_recorded" if already_marked else "recorded_for_settlement"
        print(json.dumps({"taskId": task_id, "outcome": outcome}))
    finally:
        await service.close()


def positive_int(value: str) -> int:
    parsed = int(value)
    if parsed < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return parsed


def read_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--account", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--task", type=UUID, required=True)
    parser.add_argument("--archive", type=positive_int, required=True)
    parser.add_argument("--line", type=positive_int, required=True)
    parser.add_argument("--column", type=positive_int, required=True)
    parser.add_argument("--evidence-sha256", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{64}", args.evidence_sha256):
        parser.error("--evidence-sha256 must be a lowercase SHA-256 digest")
    return args


if __name__ == "__main__":
    asyncio.run(recover(read_args()))
