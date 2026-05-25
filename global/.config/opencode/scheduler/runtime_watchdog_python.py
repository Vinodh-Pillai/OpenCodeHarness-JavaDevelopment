#!/usr/bin/env python3
import json
import os
import subprocess
import time
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from runtime_paths import run_runtime_root, service_runtime_root, kill_process_tree


RUNTIME = service_runtime_root()
LOG_DIR = RUNTIME / "scheduler" / "logs"
WATCHDOG_LOG = LOG_DIR / "runtime-watchdog-python.log"
RESTART_REQUEST = RUNTIME / "scheduler" / "restart-request.json"
INTERVAL_SECONDS = int(os.environ.get("CODEFACTORY_PY_WATCHDOG_INTERVAL_SECONDS") or os.environ.get("CODEFACTORY_WATCHDOG_INTERVAL_SECONDS") or "30")
NO_PROGRESS_SECONDS = int(os.environ.get("CODEFACTORY_WATCHDOG_NO_PROGRESS_SECONDS") or "300")
POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
DEFAULT_MAX_RETRIES = int(os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or "10")


def append(message, extra=None):
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    suffix = f" {json.dumps(extra, default=str)}" if extra else ""
    with WATCHDOG_LOG.open("a", encoding="utf-8") as handle:
        handle.write(f"[runtime_watchdog_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} {message}{suffix}\n")


def connect():
    return psycopg.connect(POSTGRES_URL, row_factory=dict_row)


def process_alive(pid):
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
        return True
    except Exception:
        pass
    if os.name == "nt":
        result = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=False)
        return str(pid) in result.stdout
    return False


def requeue_or_block(conn, task, failure_class, summary, strategy):
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,%s,%s,'[]'::jsonb) on conflict do nothing", [f"failure-{task['task_id']}-{int(time.time()*1000)}", task["run_id"], task["task_id"], task.get("attempt") or 0, failure_class, summary, task.get("heartbeat_at"), strategy])
    context = {"failure_class": failure_class, "summary": summary, "recommended_strategy": strategy, "watchdog": True}
    if int(task.get("attempt") or 0) < int(task.get("max_retries") or DEFAULT_MAX_RETRIES):
        conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
        conn.execute("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=%s and lifecycle_status='claimed'", [task["task_id"]])
        append("requeued task", {"task_id": task["task_id"], "failure_class": failure_class})
    else:
        conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
        conn.execute("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=%s and lifecycle_status in ('pending','claimed')", [task["task_id"]])
        append("blocked task", {"task_id": task["task_id"], "failure_class": failure_class})


def run_once():
    if RESTART_REQUEST.exists():
        request = json.loads(RESTART_REQUEST.read_text(encoding="utf-8"))
        RESTART_REQUEST.unlink(missing_ok=True)
        append("restart requested", request)
    with connect() as conn:
        conn.execute("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, metadata, updated_at) values ('runtime-watchdog','running',now(),now(),%s::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), metadata=excluded.metadata, updated_at=now()", [json.dumps({"interval_seconds": INTERVAL_SECONDS, "implementation": "python"})])
        expired = conn.execute("select * from tasks where status in ('claimed','running') and lease_expires_at is not null and lease_expires_at < now() order by updated_at limit 100").fetchall()
        for task in expired:
            requeue_or_block(conn, dict(task), "stuck_subagent", "task heartbeat older than lease", "restart with prior attempt context")
        no_progress = conn.execute("select t.*, a.last_progress_at from tasks t left join task_attempts a on a.task_id=t.task_id and a.claim_id=t.claim_id where t.status='running' and coalesce(a.last_progress_at, t.heartbeat_at, t.started_at) < now() - (%s::text || ' seconds')::interval order by t.updated_at limit 100", [str(NO_PROGRESS_SECONDS)]).fetchall()
        for task in no_progress:
            requeue_or_block(conn, dict(task), "stuck_subagent", "running task has no progress heartbeat", "restart with prior attempt context")
        workers = conn.execute("select w.*, t.status as task_status, t.run_id as task_run_id, t.attempt, t.max_retries, t.heartbeat_at from worker_processes w left join tasks t on t.task_id=w.task_id where w.status in ('supervisor_spawned','running') order by w.started_at limit 200").fetchall()
        for worker in workers:
            metadata = worker.get("metadata") or {}
            alive = process_alive(worker.get("pid"))
            if worker.get("task_status") in {"done", "handoff", "review", "blocked", "failed", "cancelled"}:
                kill_process_tree(metadata.get("child_pid") or worker.get("pid"))
                if metadata.get("supervisor_pid"):
                    kill_process_tree(metadata.get("supervisor_pid"))
                conn.execute("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()) where worker_id=%s", [worker["worker_id"]])
            elif not alive:
                task = {"task_id": worker["task_id"], "run_id": worker.get("task_run_id") or worker.get("run_id"), "attempt": worker.get("attempt") or 0, "max_retries": worker.get("max_retries") or DEFAULT_MAX_RETRIES, "heartbeat_at": worker.get("heartbeat_at")}
                requeue_or_block(conn, task, "stuck_subagent", "worker process exited without terminal result", "restart with prior attempt context")
        conn.commit()


def main():
    append("runtime watchdog started", {"pid": os.getpid(), "interval_seconds": INTERVAL_SECONDS})
    once = "--once" in os.sys.argv
    while True:
        try:
            run_once()
        except Exception as error:
            append("watchdog check failed", {"error": str(error)})
        if once:
            break
        time.sleep(INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
