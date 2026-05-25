#!/usr/bin/env python3
import argparse
import json
import os
import shlex
import subprocess
import sys
import time
import shutil
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from runtime_paths import ROOT, run_runtime_root, safe_name, kill_process_tree


POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
HEARTBEAT_SECONDS = int(int(os.environ.get("CODEFACTORY_WORKER_HEARTBEAT_MS") or "30000") / 1000)
LEASE_SECONDS = int(os.environ.get("CODEFACTORY_WORKER_LEASE_SECONDS") or "300")
OUTBOX_POLL_SECONDS = max(1, int(int(os.environ.get("CODEFACTORY_WORKER_OUTBOX_POLL_MS") or "1000") / 1000))
MISSING_OUTBOX_SECONDS = int(os.environ.get("CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS") or "300")
ROUTE_ONLY_MISSING_OUTBOX_SECONDS = int(os.environ.get("CODEFACTORY_ROUTE_ONLY_MISSING_OUTBOX_SECONDS") or "45")
DEFAULT_LAUNCHER_TEMPLATE = "{opencode_executable} run --agent build --dir {resolved_selected_folder} --format json Read {prompt_file} and delegate to CodeFactory role {role} using the durable scheduler contract for Vision-loop handoffs; native OpenCode sub-agent delegation remains for prompt-scoped plan/build parallelism; follow the prompt exactly."
LAUNCHER_TEMPLATE = os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND") or DEFAULT_LAUNCHER_TEMPLATE


def connect():
    return psycopg.connect(POSTGRES_URL, row_factory=dict_row)


def parse_args():
    parser = argparse.ArgumentParser()
    for item in ["task_id", "role", "worker_id", "claim_id", "selected_folder", "prompt_file", "worker_cwd", "run_id"]:
        parser.add_argument(f"--{item}", required=item not in {"claim_id"})
    return parser.parse_args()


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


def resolve_opencode_executable():
    configured = os.environ.get("CODEFACTORY_OPENCODE_EXE")
    candidates = []
    if configured:
        candidates.append(Path(configured))
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        if appdata:
            candidates.append(Path(appdata) / "npm" / "node_modules" / "opencode-ai" / "bin" / "opencode.exe")
    found = shutil.which("opencode.exe")
    if found:
        candidates.append(Path(found))
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return "opencode"


def split_launcher(args):
    template = LAUNCHER_TEMPLATE.replace("{opencode_executable}", resolve_opencode_executable()).replace("{task_id}", args.task_id).replace("{role}", args.role).replace("{selected_folder}", args.selected_folder or args.worker_cwd).replace("{resolved_selected_folder}", args.worker_cwd).replace("{prompt_file}", str(Path(args.prompt_file).resolve()))
    parts = shlex.split(template, posix=os.name != "nt")
    if "--agent" in parts:
        index = parts.index("--agent")
        if index + 1 < len(parts):
            parts[index + 1] = "build"
    return parts


def open_logs(runtime: Path, worker_id):
    log_dir = runtime / "scheduler" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    safe_worker = safe_artifact_stem(worker_id)
    stdout = open(log_dir / f"{safe_worker}.stdout.log", "a", encoding="utf-8")
    stderr = open(log_dir / f"{safe_worker}.stderr.log", "a", encoding="utf-8")
    chat = open(log_dir / f"{safe_worker}.chat.log", "a", encoding="utf-8")
    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    stdout.write(f"\n--- worker {worker_id} {now} stdout ---\n")
    stderr.write(f"\n--- worker {worker_id} {now} stderr ---\n")
    chat.write(f"\n--- worker {worker_id} {now} chat ---\n")
    stdout.flush(); stderr.flush(); chat.flush()
    return stdout, stderr, chat


def log_info(logs, message):
    logs[1].write(f"[worker_supervisor_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} {message}\n")
    logs[2].write(f"[{time.strftime('%Y-%m-%dT%H:%M:%S')}] supervisor: {message[:2000]}\n")
    logs[1].flush(); logs[2].flush()


def claim(conn, args, runtime: Path):
    claim_id = args.claim_id or f"claim-{int(time.time()*1000)}"
    session_id = f"{args.role}-{int(time.time()*1000)}"
    row = conn.execute(
        "with claimed as (update tasks set status='running', claim_id=%s, worker_id=%s, session_id=%s, attempt=attempt+1, lease_expires_at=now()+(%s::text || ' seconds')::interval, heartbeat_at=now(), started_at=now(), updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{action_bias}', jsonb_build_object('execute_now', true, 'enqueue_independent_tasks_immediately', true)) where task_id=%s and role=%s and status in ('claimed','ready','retrying') and attempt < max_retries and (worker_id is null or worker_id=%s) and (claim_id is null or claim_id=%s) returning *), inserted as (insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, commands_run) select task_id || '-' || attempt::text, run_id, task_id, attempt, claim_id, worker_id, session_id, 'running', heartbeat_at, heartbeat_at, '[]'::jsonb from claimed on conflict (task_id, attempt) do update set heartbeat_at=excluded.heartbeat_at returning task_id), locked as (insert into task_locks(lock_id, run_id, task_id, agent_role, session_id, worker_id, claim_id, selected_folder, canonical_scope, status, lease_expires_at, heartbeat_at, recovery_owner) select 'task-lock-' || task_id || '-' || claim_id, run_id, task_id, role, session_id, worker_id, claim_id, selected_folder, jsonb_build_object('read_scope', read_scope, 'edit_scope', edit_scope, 'execute_scope', execute_scope), 'active', lease_expires_at, heartbeat_at, parent_task_id from claimed on conflict do nothing returning task_id) select * from claimed",
        [claim_id, args.worker_id, session_id, str(LEASE_SECONDS), args.task_id, args.role, args.worker_id, claim_id],
    ).fetchone()
    if not row:
        raise RuntimeError("claim failed or task already claimed")
    conn.execute("update handoffs set lifecycle_status='claimed', claimed_at=now() where task_id=%s and lifecycle_status='pending'", [args.task_id])
    stem = safe_artifact_stem(args.task_id)
    session_path = runtime / "sessions" / stem / f"{args.role}.json"
    startup_path = runtime / "sessions" / stem / f"{args.role}.startup.json"
    write_json(session_path, {"task_id": args.task_id, "canonical_task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "selected_folder": args.selected_folder, "resolved_selected_folder": args.worker_cwd, "status": "running", "claim_id": claim_id, "worker_id": args.worker_id, "session_id": session_id, "attempt": row["attempt"], "heartbeat_owner": "worker_supervisor_python", "source_of_truth": "postgres"})
    write_json(startup_path, {"task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "status": "started", "worker_outbox_path": f"worker-outbox/{stem}.json", "stop_condition": "worker_outbox_handoff_result_or_blocker", "created_at": time.strftime("%Y-%m-%dT%H:%M:%S")})
    with open(args.prompt_file, "a", encoding="utf-8") as handle:
        handle.write(f"\nworker_runtime_context:\nsession_id: {session_id}\nworker_id: {args.worker_id}\nworker_outbox_path: worker-outbox/{stem}.json\nArtifact-first rule: write the startup receipt before analysis; write the worker-outbox handoff/result/blocker before exit.\nSupervisor owns heartbeat, lease extension, progress detection, and PostgreSQL mutation. Do not call heartbeat tools.\n")
    conn.commit()
    return dict(row), claim_id, session_id


def heartbeat(conn, args, claim_id, session_id, runtime: Path, child_pid=None):
    conn.execute("update tasks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval, updated_at=now() where task_id=%s and claim_id=%s", [str(LEASE_SECONDS), args.task_id, claim_id])
    conn.execute("update task_attempts set heartbeat_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
    conn.execute("update task_locks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval where task_id=%s and claim_id=%s and status='active'", [str(LEASE_SECONDS), args.task_id, claim_id])
    safe_worker = safe_artifact_stem(args.worker_id)
    metadata = {"heartbeat_owner": "worker_supervisor_python", "supervisor_pid": os.getpid(), "child_pid": child_pid, "resolved_selected_folder": args.worker_cwd, "runtime_root": str(runtime), "prompt_file": str(Path(args.prompt_file).resolve()), "stdout_log": f"scheduler/logs/{safe_worker}.stdout.log", "stderr_log": f"scheduler/logs/{safe_worker}.stderr.log", "chat_log": f"scheduler/logs/{safe_worker}.chat.log", "worker_outbox_path": f"worker-outbox/{safe_artifact_stem(args.task_id)}.json"}
    conn.execute("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, pid, command, status, heartbeat_at, metadata) values (%s,%s,%s,%s,%s,%s,%s::jsonb,'running',now(),%s::jsonb) on conflict (worker_id) do update set heartbeat_at=now(), pid=excluded.pid, status='running', metadata=excluded.metadata", [args.worker_id, args.run_id, args.task_id, args.role, args.selected_folder or args.worker_cwd, child_pid or os.getpid(), json.dumps(split_launcher(args)), json.dumps(metadata)])
    conn.commit()


def read_outbox(runtime: Path, task_id):
    file = runtime / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json"
    if not file.exists():
        return None, file
    return json.loads(file.read_text(encoding="utf-8")), file


def normalize_list(value):
    return value if isinstance(value, list) else []


def handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file: Path):
    if not payload:
        return False
    kind = payload.get("type")
    artifacts = [file.relative_to(run_runtime_root(args.run_id)).as_posix()] + normalize_list(payload.get("artifacts"))
    if kind == "handoff":
        next_role = payload.get("next_role")
        if not next_role:
            raise RuntimeError("worker-outbox handoff missing next_role")
        task_id = payload.get("task_id") or f"{args.task_id}-{next_role}-{int(time.time()*1000)}"
        required_action = payload.get("required_action") or payload.get("summary") or "Continue valid CodeFactory handoff."
        acceptance = normalize_list(payload.get("acceptance_criteria"))
        workflow_stage = payload.get("workflow_stage") or claim_info.get("next_workflow_stage") or claim_info.get("workflow_stage")
        next_workflow_stage = payload.get("next_workflow_stage") or workflow_stage
        metadata = {"source_of_truth": "postgres", "worker_outbox": artifacts[0], "delegated_by": args.role, **(payload.get("metadata") or {})}
        spawn_required = payload.get("spawn_required") is not False
        conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,%s) on conflict (task_id) do update set status=case when tasks.status in ('ready','retrying') then 'ready' else tasks.status end, metadata=tasks.metadata || excluded.metadata, updated_at=now()", [task_id, claim_info["run_id"], args.task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, next_role, args.selected_folder or args.worker_cwd, workflow_stage, next_workflow_stage, json.dumps(normalize_list(payload.get("read_scope"))), json.dumps(normalize_list(payload.get("edit_scope"))), json.dumps(normalize_list(payload.get("execute_scope"))), required_action, json.dumps(acceptance), int(payload.get("max_retries") or claim_info.get("max_retries") or 10), json.dumps(metadata), spawn_required])
        conn.execute("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'pending',%s,%s,%s::jsonb,%s) on conflict (handoff_id) do update set lifecycle_status=case when handoffs.lifecycle_status in ('pending','claimed') then handoffs.lifecycle_status else excluded.lifecycle_status end, payload=excluded.payload, spawn_required=excluded.spawn_required", [payload.get("handoff_id") or f"handoff-{task_id}", claim_info["run_id"], task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, args.role, next_role, workflow_stage, next_workflow_stage, json.dumps({**payload, "from_agent": args.role, "to_agent": next_role, "task_id": task_id, "parent_task_id": args.task_id, "run_id": claim_info["run_id"], "spawn_required": spawn_required}), spawn_required])
        conn.execute("update tasks set status='handoff', updated_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
        conn.execute("update task_attempts set status='handoff', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), payload.get("summary") or "worker-outbox handoff accepted", args.task_id, claim_id])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_handoff',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"next_task_id": task_id, "next_role": next_role})])
    elif kind in {"result", "blocker"}:
        status = "blocked" if kind == "blocker" else payload.get("status") or "done"
        if status not in {"done", "review", "blocked", "failed", "cancelled"}:
            status = "done"
        conn.execute("update tasks set status=%s, claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, updated_at=now() where task_id=%s and claim_id=%s", [status, args.task_id, claim_id])
        conn.execute("update task_attempts set status=%s, finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [status, json.dumps(artifacts), payload.get("summary") or "worker-outbox result accepted", args.task_id, claim_id])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_result',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"status": status, "summary": payload.get("summary") or ""})])
    else:
        raise RuntimeError(f"unsupported worker-outbox type: {kind}")
    conn.execute("update worker_processes set status='stopped', stopped_at=now(), exit_code=0 where worker_id=%s", [args.worker_id])
    conn.execute("update handoffs set lifecycle_status='processed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    conn.commit()
    return True


def mark_missing(conn, args, claim_info, claim_id, session_id, summary):
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values (%s,%s,%s,%s,'stuck_subagent',%s,now(),%s,'restart with prior attempt context','[]'::jsonb) on conflict do nothing", [f"failure-{args.task_id}-{int(time.time()*1000)}", claim_info["run_id"], args.task_id, claim_info.get("attempt") or 0, summary, summary])
    if int(claim_info.get("attempt") or 0) < int(claim_info.get("max_retries") or 10):
        conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps({"failure_class": "stuck_subagent", "summary": summary, "recommended_strategy": "restart with prior attempt context"}), args.task_id, claim_id])
    else:
        conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps({"failure_class": "stuck_subagent", "summary": summary}), args.task_id, claim_id])
    conn.execute("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1 where worker_id=%s", [args.worker_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    conn.commit()


def creationflags():
    if os.name != "nt":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", 0)


def main():
    args = parse_args()
    runtime = run_runtime_root(args.run_id)
    runtime.mkdir(parents=True, exist_ok=True)
    logs = open_logs(runtime, args.worker_id)
    child = None
    with connect() as conn:
        claim_info, claim_id, session_id = claim(conn, args, runtime)
        log_info(logs, f"claimed task attempt={claim_info.get('attempt')} claim_id={claim_id}")
        argv = split_launcher(args)
        log_info(logs, f"launcher={json.dumps(argv)}")
        child = subprocess.Popen(argv, cwd=args.worker_cwd, stdin=subprocess.DEVNULL, stdout=logs[0], stderr=logs[1], creationflags=creationflags())
        heartbeat(conn, args, claim_id, session_id, runtime, child.pid)
        started = time.time()
        last_heartbeat = 0
        handled = False
        while True:
            now = time.time()
            if now - last_heartbeat >= HEARTBEAT_SECONDS:
                heartbeat(conn, args, claim_id, session_id, runtime, child.pid)
                last_heartbeat = now
            payload, file = read_outbox(runtime, args.task_id)
            if payload:
                handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                break
            code = child.poll()
            if code is not None:
                payload, file = read_outbox(runtime, args.task_id)
                if payload:
                    handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                else:
                    mark_missing(conn, args, claim_info, claim_id, session_id, f"worker process exited without terminal result exit_code={code}")
                break
            timeout = ROUTE_ONLY_MISSING_OUTBOX_SECONDS if (claim_info.get("metadata") or {}).get("route_only") is True else MISSING_OUTBOX_SECONDS
            if now - started > timeout:
                kill_process_tree(child.pid)
                mark_missing(conn, args, claim_info, claim_id, session_id, f"expected worker-outbox missing after {timeout}s")
                break
            time.sleep(OUTBOX_POLL_SECONDS)
        log_info(logs, f"worker_outbox={handled}")
    for handle in logs:
        handle.close()
    sys.exit(0)


if __name__ == "__main__":
    main()
