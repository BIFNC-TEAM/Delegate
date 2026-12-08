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
from openviking.delegate_memory_execution import STOPPING_STAGE, TIMEOUT_ERROR, WRITE_INTENT_FILE
from openviking.service.task_tracker import TaskRecord, get_task_tracker
from openviking.session.session import DELEGATE_RESOURCE_REASON_SESSION_ID
from openviking.storage.vikingdb_manager import VikingDBManagerProxy
from openviking_cli.exceptions import NotFoundError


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
    retry_of_task_id: UUID | None = None


class MemorySubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dispatch_id: UUID
    index_dispatch_id: UUID
    reason: str = Field(min_length=1, max_length=2000)
    detailed_logs: bool = False


class LegacyIndexProof(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    target_uri: str
    content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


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


async def _index_verified(task: TaskRecord, ctx: RequestContext) -> bool:
    target = task.meta["target_uri"]
    return await _index_has_expected_vector(task, ctx, target, task.meta["content_sha256"])


async def _index_has_expected_vector(
    task: TaskRecord, ctx: RequestContext, target: str, content_hash: str,
) -> bool:
    result = task.result or {}
    queues = result.get("queue_status") or {}
    if (
        task.status.value != "completed" or result.get("status") != "success"
        or result.get("root_uri") != target or result.get("errors")
        or any(queue.get("error_count") for queue in queues.values())
    ):
        return False

    # Queue counters are process-local. Verify the attributed single Markdown
    # document and its persisted vector even when processing resumed after a crash.
    service = get_service()
    fs = service.viking_fs
    try:
        children = await fs.ls(target, ctx=ctx)
        leaves = [entry for entry in children if not entry.get("isDir") and not entry["name"].startswith(".")]
        if len(leaves) != 1 or not leaves[0]["name"].endswith(".md"):
            return False
        leaf_uri = f"{target}/{leaves[0]['name']}"
        content = await fs.read_file(leaf_uri, ctx=ctx)
    except (NotFoundError, FileNotFoundError):
        return False
    if hashlib.sha256(content.encode()).hexdigest() != content_hash:
        return False
    vectors = VikingDBManagerProxy(service.vikingdb_manager, ctx)
    rows = await vectors.filter(
        filter={"op": "must", "field": "uri", "conds": [leaf_uri]},
        limit=1,
        output_fields=["uri", "vector"],
    )
    return bool(rows and rows[0].get("uri") == leaf_uri and rows[0].get("vector"))


async def _index_receipt(task: TaskRecord, ctx: RequestContext) -> Response:
    return Response(status="ok", result={
        "task_id": task.task_id,
        "status": task.status.value,
        "stage": task.stage,
        "target_uri": task.meta["target_uri"],
        "content_sha256": task.meta["content_sha256"],
        "index_verified": await _index_verified(task, ctx),
    })


async def _memory_receipt(task: TaskRecord, ctx: RequestContext) -> Response:
    result = task.result or {}
    uri = task.meta["target_uri"]
    service = get_service()
    association_verified = False
    retry_safe = False
    timed_out = task.stage == STOPPING_STAGE or task.error == TIMEOUT_ERROR
    archive_uri = result.get("archive_uri")
    if task.status.value == "completed":
        if await service.viking_fs.exists(uri, ctx=ctx):
            association_verified = bool(await service._resource_memory_link_service._find_referencing_memories(
                ctx=ctx, resource_uri=uri, recursive=False,
            ))
    elif task.status.value in {"failed", "cancelled"} and task.resource_id:
        session = service.sessions.session(ctx, task.resource_id)
        candidate = f"{session._session_uri}/history/archive_001"
        if await service.viking_fs.exists(f"{candidate}/.failed.json", ctx=ctx):
            archive_uri = candidate
            retry_safe = not await service.viking_fs.exists(f"{candidate}/{WRITE_INTENT_FILE}", ctx=ctx)
    return Response(status="ok", result={
        "task_id": task.task_id,
        "status": task.status.value,
        "stage": task.stage,
        "target_uri": uri,
        "archive_uri": archive_uri,
        "association_verified": association_verified,
        "retry_safe": retry_safe,
        "timed_out": timed_out,
        "diagnostic": ({
            "stage": "execution_deadline" if timed_out else "memory_extraction",
            "providerStatus": task.status.value,
            "retrySafe": retry_safe,
        } if task.meta.get("detailed_logs") and (timed_out or task.status.value in {"failed", "cancelled"}) else None),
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
    return await _index_receipt(task, ctx)


@router.post("/knowledge-index/legacy-proof")
async def verify_legacy_index(
    proof: LegacyIndexProof, request: Request, ctx: RequestContext = Depends(get_request_context),
):
    _require_delegate(request, ctx)
    _require_index_scope(ctx, proof.target_uri)
    task = await get_task_tracker().get(str(proof.task_id), **_identity(ctx))
    if (
        task is None or task.task_type != "add_resource"
        or task.resource_id != proof.target_uri
    ):
        raise HTTPException(status_code=404, detail="Original index task does not match the selected resource")
    return Response(status="ok", result={
        "task_id": task.task_id,
        "target_uri": proof.target_uri,
        "content_sha256": proof.content_sha256,
        "status": task.status.value,
        "stage": task.stage,
        "index_verified": await _index_has_expected_vector(task, ctx, proof.target_uri, proof.content_sha256),
    })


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
    if not await _index_verified(index_task, ctx):
        raise HTTPException(status_code=409, detail="The source index is not verified")
    resource_uri = index_task.meta["target_uri"]
    _require_index_scope(ctx, resource_uri)

    task_id = _task_id(ctx, "knowledge-memory", submission.dispatch_id)
    metadata = {
        "delegate_kind": "knowledge-memory",
        "target_uri": resource_uri,
        "index_task_id": index_task.task_id,
        "reason_sha256": hashlib.sha256(reason.encode()).hexdigest(),
        "detailed_logs": submission.detailed_logs,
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
    retry_task_id = str(submission.retry_of_task_id) if submission.retry_of_task_id else None
    if retry_task_id:
        metadata["retry_of_task_id"] = retry_task_id
        original = await tracker.get(retry_task_id, **identity)
        if (
            original is None or original.task_type != "add_resource"
            or original.resource_id != submission.target_uri
            or original.status.value not in {"failed", "cancelled"}
        ):
            raise HTTPException(status_code=409, detail="Cannot confirm the original index has failed")
    async with _DISPATCH_LOCK:
        previous = await tracker.get(task_id, **identity)
        if previous is None:
            await tracker.create(
                "add_resource", resource_id=submission.target_uri, task_id=task_id, meta=metadata, **identity,
            )
            await tracker.update_stage(task_id, "dispatching", **identity)
    if previous is not None:
        if previous.meta != metadata:
            raise HTTPException(status_code=409, detail="Dispatch ID already bound to another input")
        return await _index_receipt(previous, ctx)

    store = TempUploadStore.build(request.app.state.config)
    resolved = None
    dispatch_started = False
    try:
        resolved = await store.resolve_for_consume(submission.temp_file_id, ctx)
        if Path(resolved.original_filename).suffix.lower() != ".md":
            raise ValueError("Delegate knowledge ingestion expects a normalized Markdown upload")
        if await asyncio.to_thread(_file_hash, resolved.local_path) != submission.content_sha256:
            raise ValueError("Upload hash does not match the dispatched content")
        dispatch_started = True
        service = get_service()
        if retry_task_id and await service.viking_fs.exists(submission.target_uri, ctx=ctx):
            await service.viking_fs.rm(submission.target_uri, recursive=True, ctx=ctx)

        async def add_resource():
            return await service.resources.add_resource(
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
    return await _index_receipt(task, ctx)
