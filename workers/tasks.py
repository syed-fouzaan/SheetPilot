"""RQ background worker entrypoint for hosted heavy jobs (TRD §2.4, §12).

Start with:
  rq worker default heavy ai --url "$REDIS_URL"
"""

from __future__ import annotations

import logging
import os

logger = logging.getLogger("sheetpilot.worker")


def run_worker() -> None:
    redis_url = os.environ.get("REDIS_URL", "")
    if not redis_url:
        raise SystemExit("REDIS_URL must be set to run the SheetPilot RQ worker.")
    from redis import Redis  # type: ignore[import-untyped]
    from rq import Worker  # type: ignore[import-untyped]

    conn = Redis.from_url(redis_url)
    queues = os.environ.get("RQ_QUEUES", "default,heavy,ai").split(",")
    worker = Worker([q.strip() for q in queues if q.strip()], connection=conn)
    logger.info("Starting SheetPilot worker on queues: %s", queues)
    worker.work(with_scheduler=False)


if __name__ == "__main__":
    run_worker()
