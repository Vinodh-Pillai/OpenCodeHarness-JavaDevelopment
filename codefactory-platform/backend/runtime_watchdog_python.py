#!/usr/bin/env python3
import csv
import io
import json
import os
import subprocess
import time
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from runtime_paths import run_runtime_root, service_runtime_root, kill_process_tree, safe_name


RUNTIME = service_runtime_root()
LOG_DIR = RUNTIME / "scheduler" / "logs"
WATCHDOG_LOG = LOG_DIR / "runtime-watchdog-python.log"
RESTART_REQUEST = RUNTIME / "scheduler" / "restart-request.json"
INTERVAL_SECONDS = int(os.environ.get("CODEFACTORY_PY_WATCHDOG_INTERVAL_SECONDS") or os.environ.get("CODEFACTORY_WATCHDOG_INTERVAL_SECONDS") or "30")
NO_PROGRESS_SECONDS = int(os.environ.get("CODEFACTORY_WATCHDOG_NO_PROGRESS_SECONDS") or "300")
POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
POSTGRES_CONNECT_TIMEOUT_SECONDS = int(os.environ.get("CODEFACTORY_PG_CONNECT_TIMEOUT_SECONDS") or "5")
DEFAULT_MAX_RETRIES = int(os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or "10")


def safe_artifact_stem(value, max_length=80):
    text = safe_name(value, "artifact")
    if len(text) <= max_length:
        return text
    import hashlib
    digest = hashlib.sha256(text.encode()).hexdigest()[:12]
    return f"{text[: max(12, max_length - len(digest) - 1)]}-{digest}"


def write_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")


def selected_runtime_root(task, worker=None):
    metadata = (worker or {}).get("metadata") or {}
    selected = metadata.get("resolved_selected_folder") or (worker or {}).get("selected_folder") or task.get("selected_folder")
    if not selected:
        return None
    run_id = task.get("run_id") or (worker or {}).get("run_id")
    if not run_id:
        return None
    return Path(selected).resolve() / ".agent-runtime" / "runs" / safe_name(run_id, "run") / "current"


def selected_runtime_relative(file: Path, selected_root: Path):
    try:
        return file.resolve().relative_to(selected_root.resolve()).as_posix()
    except Exception:
        return str(file).replace("\\", "/")


def is_principal_review_task(task, worker=None):
    role = task.get("role") or (worker or {}).get("role")
    return role == "principal-engineer" and task.get("next_workflow_stage") == "principal_technical_review"


def principal_review_blocker_fields(task):
    metadata = task.get("metadata") or {}
    inputs_read = [
        f".agent-runtime/runs/{safe_name(task.get('run_id'), 'run')}/current/intake/requirement-source-index.md",
        metadata.get("worker_outbox"),
    ]
    inputs_read = [item for item in inputs_read if item]
    return {
        "verdict": "blocked",
        "failure_subclass": "principal_review_no_verdict",
        "workflow_stage": task.get("workflow_stage"),
        "next_workflow_stage": task.get("next_workflow_stage"),
        "required_next_owner": "runtime-maintainer",
        "recommended_strategy": "restart with prior attempt context; do not synthesize principal technical approval",
        "no_approval_synthesized": True,
        "route_only": False,
        "inputs_read": inputs_read,
        "artifacts_created": [f"blockers/{safe_artifact_stem(task['task_id'])}.watchdog-blocker.json"],
        "source_citations": [
            f".agent-runtime/runs/{safe_name(task.get('run_id'), 'run')}/current/intake/requirement-source-index.md",
            "Mortgage Rules and Pricing Engine.md",
            "Mortgage Dynamic Pricing PII Plans.md",
            "world-class-pricing-engine/05-implementation-roadmap.md",
            "projects/scenario-service/",
        ],
        "terminal_artifact": f"blockers/{safe_artifact_stem(task['task_id'])}.watchdog-blocker.json",
        "next_role": "runtime-maintainer",
        "spawn_required": False,
        "acceptance_criteria": task.get("acceptance_criteria") or [],
        "current_workflow_stage": task.get("workflow_stage"),
    }


def write_fallback_outbox(task, summary, worker=None):
    stem = safe_artifact_stem(task["task_id"])
    run_root = run_runtime_root(task["run_id"])
    outbox_path = run_root / "worker-outbox" / f"{stem}.json"
    blocker_path = run_root / "blockers" / f"{stem}.watchdog-blocker.json"
    blocker_rel = f"blockers/{stem}.watchdog-blocker.json"
    artifacts = [f"worker-outbox/{stem}.json", blocker_rel, f"sessions/{stem}/{task.get('role') or (worker or {}).get('role') or 'worker'}.startup.json"]
    selected_root = selected_runtime_root(task, worker)
    selected_outbox_path = None
    if selected_root:
        selected_outbox_path = selected_root / "worker-outbox" / f"{stem}.json"
        selected_blocker_path = selected_root / "blockers" / f"{stem}.watchdog-blocker.json"
        selected_log_path = selected_root / "scheduler" / "logs" / f"{safe_artifact_stem((worker or {}).get('worker_id') or task['task_id'])}.watchdog.log"
        selected_log_path.parent.mkdir(parents=True, exist_ok=True)
        with selected_log_path.open("a", encoding="utf-8") as handle:
            handle.write(f"[runtime_watchdog_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} {summary}\n")
        artifacts.extend([
            f"selected-folder:{selected_runtime_relative(selected_outbox_path, selected_root)}",
            f"selected-folder:{selected_runtime_relative(selected_blocker_path, selected_root)}",
            f"selected-folder:{selected_runtime_relative(selected_log_path, selected_root)}",
        ])
    principal_review_blocked = is_principal_review_task(task, worker)
    terminal_summary = (
        f"principal technical review exited without verdict or handoff; {summary}; no approval synthesized"
        if principal_review_blocked
        else summary
    )
    payload = {
        "type": "blocker",
        "status": "blocked",
        "failure_class": "stuck_subagent",
        "summary": terminal_summary,
        "task_id": task["task_id"],
        "role": task.get("role") or (worker or {}).get("role"),
        "run_id": task["run_id"],
        "worker_id": (worker or {}).get("worker_id"),
        "artifacts": artifacts[1:],
        "artifacts_created": [blocker_rel],
        "terminal_artifact": blocker_rel,
        "created_by": "runtime_watchdog_python",
    }
    if principal_review_blocked:
        payload.update(principal_review_blocker_fields(task))
    write_json(outbox_path, payload)
    write_json(blocker_path, payload)
    if selected_outbox_path:
        write_json(selected_outbox_path, payload)
        write_json(selected_blocker_path, payload)
    return artifacts


def append(message, extra=None):
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    suffix = f" {json.dumps(extra, default=str)}" if extra else ""
    with WATCHDOG_LOG.open("a", encoding="utf-8") as handle:
        handle.write(f"[runtime_watchdog_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} {message}{suffix}\n")


def connect():
    return psycopg.connect(POSTGRES_URL, row_factory=dict_row, connect_timeout=POSTGRES_CONNECT_TIMEOUT_SECONDS)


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
        output = result.stdout.strip()
        if not output or output.startswith("INFO:"):
            return False
        try:
            rows = list(csv.reader(io.StringIO(output)))
            return any(len(row) > 1 and row[1] == str(pid) for row in rows)
        except Exception:
            return False
    return False


def table_exists(conn, table):
    return bool(conn.execute("select to_regclass(%s) as name", [table]).fetchone()["name"])


def recompute_active_cohort_status(conn, run_id, cohort_id, graph_metadata):
    if not run_id or not cohort_id or cohort_id == "single" or not table_exists(conn, "active_cohorts"):
        return
    cohort = conn.execute("select * from active_cohorts where run_id=%s and cohort_id=%s", [run_id, cohort_id]).fetchone()
    if not cohort:
        return
    node_ids = cohort.get("node_ids") or []
    if isinstance(node_ids, str):
        try:
            node_ids = json.loads(node_ids)
        except Exception:
            node_ids = []
    statuses = []
    if table_exists(conn, "work_units"):
        if node_ids:
            statuses.extend(row["status"] for row in conn.execute("select status from work_units where run_id=%s and node_id = any(%s)", [run_id, node_ids]).fetchall() if row.get("status"))
        else:
            statuses.extend(row["status"] for row in conn.execute("select status from work_units where run_id=%s and metadata->>'cohort_id'=%s", [run_id, cohort_id]).fetchall() if row.get("status"))
    if table_exists(conn, "dag_nodes"):
        if node_ids:
            statuses.extend(row["status"] for row in conn.execute("select status from dag_nodes where run_id=%s and node_id = any(%s)", [run_id, node_ids]).fetchall() if row.get("status"))
        else:
            statuses.extend(row["status"] for row in conn.execute("select status from dag_nodes where run_id=%s and metadata->>'cohort_id'=%s", [run_id, cohort_id]).fetchall() if row.get("status"))
    normalized = ["closed" if status in {"closed", "done", "completed"} else "running" if status in {"claimed", "running", "in_progress", "ready", "retrying"} else str(status) for status in statuses]
    if not normalized:
        return
    if all(status == "closed" for status in normalized):
        cohort_status = "closed"
    elif any(status == "blocked" for status in normalized):
        cohort_status = "blocked"
    elif any(status == "running" for status in normalized):
        cohort_status = "running"
    elif all(status == "verifying" for status in normalized):
        cohort_status = "verifying"
    else:
        cohort_status = "active"
    source = "active_cohorts.node_ids" if node_ids else "metadata.cohort_id_fallback"
    conn.execute("update active_cohorts set status=%s, updated_at=now(), metadata=metadata || %s::jsonb where run_id=%s and cohort_id=%s", [cohort_status, json.dumps({**graph_metadata, "cohort_status_source": source, "cohort_work_statuses": normalized}), run_id, cohort_id])


def sync_work_graph_state(conn, task, status, failure_class=None):
    metadata = task.get("metadata") or {}
    run_id = task.get("run_id")
    task_id = task.get("task_id")
    if not run_id or not task_id:
        return
    graph_metadata = {"last_task_id": task_id, "last_task_status": status, "failure_class": failure_class, "updated_by": "runtime_watchdog_python"}
    work_unit_id = metadata.get("work_unit_id") or metadata.get("unit_id")
    node_id = metadata.get("dag_node_id") or metadata.get("node_id")
    dag_id = metadata.get("dag_id")
    pii_id = metadata.get("active_pii_id") or metadata.get("pii_id")
    cohort_id = metadata.get("cohort_id") or "single"
    dependency_state = "blocked" if status == "blocked" else "ready_parallel"
    if table_exists(conn, "work_units") and work_unit_id:
        conn.execute("update work_units set status=%s, updated_at=now(), metadata=metadata || %s::jsonb where run_id=%s and work_unit_id=%s", [status, json.dumps(graph_metadata), run_id, work_unit_id])
    if table_exists(conn, "dag_nodes") and (node_id or task_id):
        conn.execute("update dag_nodes set status=%s, dependency_state=%s, updated_at=now(), metadata=metadata || %s::jsonb where run_id=%s and (node_id=%s or task_id=%s)", [status, dependency_state, json.dumps(graph_metadata), run_id, node_id, task_id])
    if table_exists(conn, "pii_status_index") and pii_id:
        conn.execute(
            """
            insert into pii_status_index(run_id, pii_id, cohort_id, status, activation_state, dependency_state, active_task_count, blocked_task_count, done_task_count, metadata, updated_at)
            values (%s,%s,%s,%s,'active',%s,0,%s,%s,%s::jsonb,now())
            on conflict (run_id, pii_id, cohort_id) do update set
              status=excluded.status,
              dependency_state=excluded.dependency_state,
              blocked_task_count=pii_status_index.blocked_task_count + excluded.blocked_task_count,
              done_task_count=pii_status_index.done_task_count + excluded.done_task_count,
              metadata=pii_status_index.metadata || excluded.metadata,
              updated_at=now()
            """,
            [run_id, pii_id, cohort_id, status, dependency_state, 1 if status == "blocked" else 0, 1 if status == "done" else 0, json.dumps(graph_metadata)],
        )
    recompute_active_cohort_status(conn, run_id, cohort_id, graph_metadata)


def requeue_or_block(conn, task, failure_class, summary, strategy, artifacts=None):
    artifacts = artifacts or []
    blocked_context = task.get("blocked_context") or (task.get("metadata") or {}).get("blocked_context") or {}
    if failure_class == "invalid_handoff_artifact" or blocked_context.get("failure_class") == "invalid_handoff_artifact":
        failure_class = "invalid_handoff_artifact"
        strategy = "deterministic contract failure; block for runtime-maintainer repair, do not retry"
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb) on conflict do nothing", [f"failure-{task['task_id']}-{int(time.time()*1000)}", task["run_id"], task["task_id"], task.get("attempt") or 0, failure_class, summary, task.get("heartbeat_at"), strategy, json.dumps(artifacts)])
    context = {"failure_class": failure_class, "summary": summary, "recommended_strategy": strategy, "watchdog": True, "terminal_artifact": artifacts[0] if artifacts else None, "model_override": "openai/gpt-5.5"}
    if failure_class != "invalid_handoff_artifact" and int(task.get("attempt") or 0) < int(task.get("max_retries") or DEFAULT_MAX_RETRIES):
        sync_work_graph_state(conn, task, "ready", failure_class)
        conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
        conn.execute("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=%s and lifecycle_status='claimed'", [task["task_id"]])
        append("requeued task", {"task_id": task["task_id"], "failure_class": failure_class})
    else:
        sync_work_graph_state(conn, task, "blocked", failure_class)
        conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
        conn.execute("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=%s and lifecycle_status in ('pending','claimed')", [task["task_id"]])
        append("blocked task", {"task_id": task["task_id"], "failure_class": failure_class})
    conn.execute("update task_attempts set status=case when %s::text='blocked' then 'blocked' else status end, finished_at=case when %s::text='blocked' then coalesce(finished_at, now()) else finished_at end, artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and attempt=%s", ["blocked" if int(task.get("attempt") or 0) >= int(task.get("max_retries") or DEFAULT_MAX_RETRIES) else "retrying", "blocked" if int(task.get("attempt") or 0) >= int(task.get("max_retries") or DEFAULT_MAX_RETRIES) else "retrying", json.dumps(artifacts), summary, task["task_id"], task.get("attempt") or 0])
    conn.execute("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()), exit_code=coalesce(exit_code, 1) where task_id=%s and status in ('supervisor_spawned','running')", [task["task_id"]])


def run_once():
    if RESTART_REQUEST.exists():
        request = json.loads(RESTART_REQUEST.read_text(encoding="utf-8"))
        RESTART_REQUEST.unlink(missing_ok=True)
        append("restart requested", request)
    with connect() as conn:
        conn.execute("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, metadata, updated_at) values ('runtime-watchdog','running',now(),now(),%s::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), metadata=excluded.metadata, updated_at=now()", [json.dumps({"interval_seconds": INTERVAL_SECONDS, "implementation": "python"})])
        expired = conn.execute(
            """
            select *
            from tasks t
            where t.status in ('claimed','running')
              and t.lease_expires_at is not null
              and t.lease_expires_at < now()
              and coalesce(t.metadata->'blocked_context'->>'failure_class','') <> 'invalid_handoff_artifact'
              and exists (
                select 1
                from worker_processes w
                where w.task_id=t.task_id
                  and w.status in ('supervisor_spawned','running')
              )
              and not exists (
                select 1
                from worker_processes w
                where w.task_id=t.task_id
                  and w.status in ('supervisor_spawned','running')
                  and w.heartbeat_at >= now() - (%s::text || ' seconds')::interval
              )
            order by t.updated_at
            limit 100
            """,
            [str(INTERVAL_SECONDS * 2)],
        ).fetchall()
        for task in expired:
            requeue_or_block(conn, dict(task), "stuck_subagent", "task heartbeat older than lease", "restart with prior attempt context")
        no_progress = conn.execute(
            """
            select t.*, a.last_progress_at
            from tasks t
            left join task_attempts a on a.task_id=t.task_id and a.claim_id=t.claim_id
            where t.status='running'
              and coalesce(t.metadata->'blocked_context'->>'failure_class','') <> 'invalid_handoff_artifact'
              and coalesce(a.last_progress_at, t.heartbeat_at, t.started_at) < now() - (%s::text || ' seconds')::interval
              and exists (
                select 1
                from worker_processes w
                where w.task_id=t.task_id
                  and w.status in ('supervisor_spawned','running')
              )
              and not exists (
                select 1
                from worker_processes w
                where w.task_id=t.task_id
                  and w.status in ('supervisor_spawned','running')
                  and w.heartbeat_at >= now() - (%s::text || ' seconds')::interval
              )
            order by t.updated_at
            limit 100
            """,
            [str(NO_PROGRESS_SECONDS), str(INTERVAL_SECONDS * 2)],
        ).fetchall()
        for task in no_progress:
            requeue_or_block(conn, dict(task), "stuck_subagent", "running task has no progress heartbeat", "restart with prior attempt context")
        workers = conn.execute("select w.*, t.status as task_status, t.run_id as task_run_id, t.attempt, t.max_retries, t.heartbeat_at, t.metadata as task_metadata from worker_processes w left join tasks t on t.task_id=w.task_id where w.status in ('supervisor_spawned','running') order by w.started_at limit 200").fetchall()
        for worker in workers:
            metadata = worker.get("metadata") or {}
            alive = process_alive(worker.get("pid"))
            if worker.get("task_status") in {"done", "handoff", "review", "blocked", "failed", "cancelled"}:
                graph_status = "done" if worker.get("task_status") in {"done", "handoff", "review"} else "blocked"
                sync_work_graph_state(conn, {"task_id": worker["task_id"], "run_id": worker.get("task_run_id") or worker.get("run_id"), "metadata": worker.get("task_metadata") or {}}, graph_status, None if graph_status == "done" else "terminal_task_status")
                kill_process_tree(metadata.get("child_pid") or worker.get("pid"))
                if metadata.get("supervisor_pid"):
                    kill_process_tree(metadata.get("supervisor_pid"))
                conn.execute("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()) where worker_id=%s", [worker["worker_id"]])
            elif not alive:
                task = {"task_id": worker["task_id"], "run_id": worker.get("task_run_id") or worker.get("run_id"), "role": worker.get("role"), "selected_folder": worker.get("selected_folder"), "attempt": worker.get("attempt") or 0, "max_retries": worker.get("max_retries") or DEFAULT_MAX_RETRIES, "heartbeat_at": worker.get("heartbeat_at"), "metadata": worker.get("task_metadata") or {}}
                summary = "worker process exited without terminal result"
                artifacts = write_fallback_outbox(task, summary, dict(worker))
                requeue_or_block(conn, task, "stuck_subagent", summary, "restart with prior attempt context", artifacts)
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
