"""Authenticated OpenViking operations used by the Delegate ingestion worker."""

import asyncio
import hashlib
import hmac
import re
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.server.telemetry import run_operation
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service.task_tracker import TaskRecord, get_task_tracker
from openviking.session.session import DELEGATE_RESOURCE_REASON_SESSION_ID


router = APIRouter(prefix="/api/v1/delegate", tags=["Delegate knowledge ingestion"])
_DISPATCH_LOCK = asyncio.Lock()
_INDEX_TARGET = re.compile(
    r"viking://resources/delegate/(workspaces|reps)/([a-z0-9._-]+)/knowledge/([a-z0-9._-]+\.md)"
)


class IndexSubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dispatch_id: UUID
    temp_file_id: str = Field(pattern=r"^shared_[a-zA-Z0-9_-]+$")
    target_uri: str
    content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class MemorySubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dispatch_id: UUID
    index_dispatch_id: UUID
    reason: str = Field(min_length=1, max_length=2000)


def _require_delegate(request: Request, ctx: RequestContext) -> None:
    key = request.app.state.config.root_api_key
    if (
        not key or not ctx.api_key or not hmac.compare_digest(key, ctx.api_key)
        or ctx.account_id != "delegate" or not ctx.user.user_id.startswith("owner-")
        or ctx.actor_peer_id is not None
    ):
        raise HTTPException(status_code=403, detail="Delegate ingestion authentication required")


def _require_index_scope(ctx: RequestContext, uri: str) -> None:
    match = _INDEX_TARGET.fullmatch(uri)
    if not match:
        raise HTTPException(status_code=400, detail="Invalid Delegate knowledge index URI")
    scope, name, _filename = match.groups()
    if name in {".", ".."} or (scope == "workspaces" and ctx.user.user_id != f"owner-{name}"):
        raise HTTPException(status_code=403, detail="Index URI does not match the workspace")


def _task_id(ctx: RequestContext, kind: str, dispatch_id: UUID) -> str:
    return str(uuid5(NAMESPACE_URL, f"delegate:{kind}:{ctx.account_id}:{ctx.user.user_id}:{dispatch_id}"))


def _identity(ctx: RequestContext) -> dict[str, str]:
    return {"account_id": ctx.account_id, "user_id": ctx.user.user_id}


def _index_verified(task: TaskRecord) -> bool:
    result = task.result or {}
    queues = result.get("queue_status") or {}
    embedding = queues.get("Embedding") or {}
    return (
        task.status.value == "completed" and result.get("status") == "success"
        and result.get("root_uri") == task.meta["target_uri"] and embedding.get("processed", 0) > 0
        and not result.get("errors")
        and all(not queue.get("error_count") for queue in queues.values())
    )


def _index_receipt(task: TaskRecord) -> Response:
    return Response(status="ok", result={
        "task_id": task.task_id,
        "status": task.status.value,
        "stage": task.stage,
        "target_uri": task.meta["target_uri"],
        "content_sha256": task.meta["content_sha256"],
        "index_verified": _index_verified(task),
    })


async def _memory_receipt(task: TaskRecord, ctx: RequestContext) -> Response:
    result = task.result or {}
    uri = task.meta["target_uri"]
    association_verified = False
    if task.status.value == "completed":
        service = get_service()
        if await service.viking_fs.exists(uri, ctx=ctx):
            association_verified = bool(await service._resource_memory_link_service._find_referencing_memories(
                ctx=ctx, resource_uri=uri, recursive=False,
            ))
    return Response(status="ok", result={
        "task_id": task.task_id,
        "status": task.status.value,
        "stage": task.stage,
        "target_uri": uri,
        "archive_uri": result.get("archive_uri"),
        "association_verified": association_verified,
    })


def _file_hash(path: str) -> str:
    with Path(path).open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


@router.get("/knowledge-index/{dispatch_id}")
async def get_index(
    dispatch_id: UUID, request: Request, ctx: RequestContext = Depends(get_request_context),
):
    _require_delegate(request, ctx)
    task = await get_task_tracker().get(_task_id(ctx, "knowledge-index", dispatch_id), **_identity(ctx))
    if task is None or task.meta.get("delegate_kind") != "knowledge-index":
        raise HTTPException(status_code=404, detail="Index dispatch not found")
    return _index_receipt(task)


@router.get("/knowledge-memory/{dispatch_id}")
async def get_memory(
    dispatch_id: UUID, request: Request, ctx: RequestContext = Depends(get_request_context),
):
    _require_delegate(request, ctx)
    task = await get_task_tracker().get(_task_id(ctx, "knowledge-memory", dispatch_id), **_identity(ctx))
    if task is None or task.meta.get("delegate_kind") != "knowledge-memory":
        raise HTTPException(status_code=404, detail="Memory dispatch not found")
    return await _memory_receipt(task, ctx)


@router.post("/knowledge-memory")
async def submit_memory(
    submission: MemorySubmission,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    _require_delegate(request, ctx)
    reason = submission.reason.strip()
    if not reason:
        raise HTTPException(status_code=400, detail="A memory association reason is required")
    tracker = get_task_tracker()
    identity = _identity(ctx)
    index_task = await tracker.get(
        _task_id(ctx, "knowledge-index", submission.index_dispatch_id), **identity,
    )
    if index_task is None or index_task.meta.get("delegate_kind") != "knowledge-index":
        raise HTTPException(status_code=404, detail="Index dispatch not found")
    if not _index_verified(index_task):
        raise HTTPException(status_code=409, detail="The source index is not verified")
    resource_uri = index_task.meta["target_uri"]
    _require_index_scope(ctx, resource_uri)

    task_id = _task_id(ctx, "knowledge-memory", submission.dispatch_id)
    metadata = {
        "delegate_kind": "knowledge-memory",
        "target_uri": resource_uri,
        "index_task_id": index_task.task_id,
        "reason_sha256": hashlib.sha256(reason.encode()).hexdigest(),
    }
    async with _DISPATCH_LOCK:
        previous = await tracker.get(task_id, **identity)
        if previous is None:
            await tracker.create(
                "session_commit", resource_id=f"{DELEGATE_RESOURCE_REASON_SESSION_ID}-{task_id}",
                task_id=task_id, meta=metadata, **identity,
            )
            await tracker.update_stage(task_id, "dispatching", **identity)
    if previous is not None:
        if previous.meta != metadata:
            raise HTTPException(status_code=409, detail="Dispatch ID already bound to another input")
        return await _memory_receipt(previous, ctx)

    service = get_service()
    if not await service.viking_fs.exists(resource_uri, ctx=ctx):
        await tracker.fail(task_id, "The indexed source is no longer available", **identity)
    else:
        receipt = await service._resource_memory_link_service.on_resource_added(
            ctx=ctx, resource_uri=resource_uri, reason=reason, delegate_task_id=task_id,
        )
        if receipt.get("commit_task_id") != task_id:
            await tracker.fail(task_id, "Provider did not queue the requested memory association", **identity)

    task = await tracker.get(task_id, **identity)
    if task is None:
        raise HTTPException(status_code=503, detail="Memory dispatch result temporarily unavailable")
    return await _memory_receipt(task, ctx)


@router.post("/knowledge-index")
async def submit_index(
    submission: IndexSubmission,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    _require_delegate(request, ctx)
    _require_index_scope(ctx, submission.target_uri)
    tracker = get_task_tracker()
    identity = _identity(ctx)
    task_id = _task_id(ctx, "knowledge-index", submission.dispatch_id)
    metadata = {
        "delegate_kind": "knowledge-index",
        "target_uri": submission.target_uri,
        "content_sha256": submission.content_sha256,
    }
    async with _DISPATCH_LOCK:
        previous = await tracker.get(task_id, **identity)
        if previous is not None:
            if previous.meta != metadata:
                raise HTTPException(status_code=409, detail="Dispatch ID already bound to another input")
            return _index_receipt(previous)
        await tracker.create(
            "add_resource", resource_id=submission.target_uri, task_id=task_id, meta=metadata, **identity,
        )
        await tracker.update_stage(task_id, "dispatching", **identity)

    store = TempUploadStore.build(request.app.state.config)
    resolved = None
    dispatch_started = False
    try:
        resolved = await store.resolve_for_consume(submission.temp_file_id, ctx)
        if await asyncio.to_thread(_file_hash, resolved.local_path) != submission.content_sha256:
            raise ValueError("Upload hash does not match the dispatched content")
        dispatch_started = True
        async def add_resource():
            return await get_service().resources.add_resource(
                path=resolved.local_path, ctx=ctx, to=submission.target_uri,
                source_name=resolved.original_filename, temp_file_id=submission.temp_file_id,
                wait=False, reason="", delegate_task_id=task_id,
            )

        execution = await run_operation(
            operation="delegate.knowledge_index", telemetry=False, fn=add_resource,
        )
        if execution.result.get("task_id") != task_id:
            await tracker.fail(task_id, "Provider did not queue the requested index", **identity)
            await store.mark_failed(resolved, ctx)
        else:
            await store.mark_consumed(resolved, ctx)
    except Exception:
        if resolved is not None:
            await store.mark_failed(resolved, ctx)
        # A failure in upload handling is useful, but a lost response after
        # dispatch must not replace the worker's outcome. An unconfirmed
        # reservation remains queryable by its original dispatch ID.
        if not dispatch_started:
            await tracker.fail(task_id, "Could not validate the dispatched upload", **identity)
    finally:
        if resolved is not None:
            await resolved.cleanup()

    task = await tracker.get(task_id, **identity)
    if task is None:
        raise HTTPException(status_code=503, detail="Index dispatch result temporarily unavailable")
    return _index_receipt(task)
