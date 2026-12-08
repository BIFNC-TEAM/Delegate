"""Shared execution evidence for Delegate resource memory attempts."""

import math
import logging
import os
from contextvars import ContextVar
from typing import Awaitable, Callable


WRITE_INTENT_FILE = ".delegate-memory-write-started"
STOPPING_STAGE = "delegate_memory_stopping"
TIMEOUT_ERROR = "Delegate resource memory execution timed out"

record_resource_memory_write: ContextVar[Callable[[], Awaitable[None]] | None] = ContextVar(
    "record_resource_memory_write", default=None,
)


class _ResourceMemoryLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return record_resource_memory_write.get() is None


_LOG_FILTER = _ResourceMemoryLogFilter()


def protect_resource_memory_logs() -> None:
    loggers = [logging.getLogger()]
    loggers.extend(
        logger for logger in logging.root.manager.loggerDict.copy().values()
        if isinstance(logger, logging.Logger)
    )
    for logger in loggers:
        for handler in logger.handlers:
            handler.addFilter(_LOG_FILTER)


def resource_memory_deadline_seconds() -> float:
    configured = os.getenv("OPENVIKING_DELEGATE_MEMORY_DEADLINE_SECONDS", "300")
    seconds = float(configured)
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("The resource memory execution deadline must be positive and finite")
    return seconds
