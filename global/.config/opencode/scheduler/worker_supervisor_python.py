#!/usr/bin/env python3
import argparse
import json
import os
import shlex
import subprocess
import sys
import time
import shutil
import uuid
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
# The prompt file governs native OpenCode sub-agent delegation; do not append
# extra positional words after --file because opencode treats them as file paths.
DEFAULT_LAUNCHER_TEMPLATE = "{opencode_executable} run --agent {role} --dir {resolved_selected_folder} --format json Follow-attached-CodeFactory-worker-bootstrap --file {prompt_file}"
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


def selected_runtime_root(args):
    return Path(args.worker_cwd) / ".agent-runtime" / "current"


def selected_runtime_relative(path: Path, args):
    try:
        return path.resolve().relative_to(selected_runtime_root(args).resolve()).as_posix()
    except Exception:
        return str(path).replace("\\", "/")


def archive_stale_outbox(args, runtime: Path, claim_id: str):
    stem = safe_artifact_stem(args.task_id)
    for file in [
        runtime / "worker-outbox" / f"{stem}.json",
        selected_runtime_root(args) / "worker-outbox" / f"{stem}.json",
        Path(args.worker_cwd) / "worker-outbox" / f"{stem}.json",
    ]:
        if not file.exists():
            continue
        archive_dir = file.parent / "stale"
        archive_dir.mkdir(parents=True, exist_ok=True)
        archive_name = f"{stem}.{safe_artifact_stem(claim_id)}.{int(time.time() * 1000)}.json"
        shutil.move(str(file), str(archive_dir / archive_name))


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
    if not os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND"):
        return [
            resolve_opencode_executable(),
            "run",
            "--agent",
            args.role,
            "--dir",
            args.worker_cwd,
            "--format",
            "json",
            "Follow-attached-CodeFactory-worker-bootstrap",
            "--file",
            str(Path(args.prompt_file).resolve()),
        ]
    template = LAUNCHER_TEMPLATE.replace("{opencode_executable}", resolve_opencode_executable()).replace("{task_id}", args.task_id).replace("{role}", args.role).replace("{selected_folder}", args.selected_folder or args.worker_cwd).replace("{resolved_selected_folder}", args.worker_cwd).replace("{prompt_file}", str(Path(args.prompt_file).resolve()))
    parts = shlex.split(template, posix=os.name != "nt")
    if "--agent" in parts:
        index = parts.index("--agent")
        if index + 1 < len(parts):
            parts[index + 1] = args.role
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


def mirror_log_marker(args, worker_id, message):
    log_dir = selected_runtime_root(args) / "scheduler" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    safe_worker = safe_artifact_stem(worker_id)
    marker = log_dir / f"{safe_worker}.supervisor.log"
    with marker.open("a", encoding="utf-8") as handle:
        handle.write(f"[worker_supervisor_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} {message}\n")
    return marker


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
    archive_stale_outbox(args, runtime, claim_id)
    session_path = runtime / "sessions" / stem / f"{args.role}.json"
    startup_path = runtime / "sessions" / stem / f"{args.role}.startup.json"
    write_json(session_path, {"task_id": args.task_id, "canonical_task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "selected_folder": args.selected_folder, "resolved_selected_folder": args.worker_cwd, "status": "running", "claim_id": claim_id, "worker_id": args.worker_id, "session_id": session_id, "attempt": row["attempt"], "heartbeat_owner": "worker_supervisor_python", "source_of_truth": "postgres"})
    write_json(startup_path, {"task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "status": "started", "worker_outbox_path": f".agent-runtime/current/worker-outbox/{stem}.json", "stop_condition": "worker_outbox_handoff_result_or_blocker", "created_at": time.strftime("%Y-%m-%dT%H:%M:%S")})
    with open(args.prompt_file, "a", encoding="utf-8") as handle:
        handle.write(f"\nworker_runtime_context:\nsession_id: {session_id}\nworker_id: {args.worker_id}\nworker_outbox_path: .agent-runtime/current/worker-outbox/{stem}.json\nArtifact-first rule: write the startup receipt before analysis; write the worker-outbox handoff/result/blocker before exit.\nSupervisor owns heartbeat, lease extension, progress detection, and PostgreSQL mutation. Do not call heartbeat tools.\n")
    conn.commit()
    return dict(row), claim_id, session_id


def heartbeat(conn, args, claim_id, session_id, runtime: Path, child_pid=None):
    conn.execute("update tasks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval, updated_at=now() where task_id=%s and claim_id=%s", [str(LEASE_SECONDS), args.task_id, claim_id])
    conn.execute("update task_attempts set heartbeat_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
    conn.execute("update task_locks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval where task_id=%s and claim_id=%s and status='active'", [str(LEASE_SECONDS), args.task_id, claim_id])
    safe_worker = safe_artifact_stem(args.worker_id)
    metadata = {"heartbeat_owner": "worker_supervisor_python", "supervisor_pid": os.getpid(), "child_pid": child_pid, "resolved_selected_folder": args.worker_cwd, "runtime_root": str(runtime), "prompt_file": str(Path(args.prompt_file).resolve()), "stdout_log": f"scheduler/logs/{safe_worker}.stdout.log", "stderr_log": f"scheduler/logs/{safe_worker}.stderr.log", "chat_log": f"scheduler/logs/{safe_worker}.chat.log", "worker_outbox_path": f".agent-runtime/current/worker-outbox/{safe_artifact_stem(args.task_id)}.json"}
    conn.execute("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, pid, command, status, heartbeat_at, metadata) values (%s,%s,%s,%s,%s,%s,%s::jsonb,'running',now(),%s::jsonb) on conflict (worker_id) do update set heartbeat_at=now(), pid=excluded.pid, status='running', metadata=excluded.metadata", [args.worker_id, args.run_id, args.task_id, args.role, args.selected_folder or args.worker_cwd, child_pid or os.getpid(), json.dumps(split_launcher(args)), json.dumps(metadata)])
    conn.commit()


def read_outbox(runtime: Path, task_id, worker_cwd=None):
    file = runtime / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json"
    if file.exists():
        payload = json.loads(file.read_text(encoding="utf-8"))
        wrapped = payload.get("payload") if isinstance(payload, dict) else None
        return wrapped if isinstance(wrapped, dict) and wrapped.get("type") else payload, file
    if worker_cwd:
        for mirror in [
            Path(worker_cwd) / ".agent-runtime" / "current" / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json",
            Path(worker_cwd) / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json",
        ]:
            if not mirror.exists():
                continue
            file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(mirror, file)
            payload = json.loads(file.read_text(encoding="utf-8"))
            wrapped = payload.get("payload") if isinstance(payload, dict) else None
            return wrapped if isinstance(wrapped, dict) and wrapped.get("type") else payload, file
    return None, file


def normalize_list(value):
    return value if isinstance(value, list) else []


def validate_handoff_artifacts(payload, args, claim_info):
    artifacts = normalize_list(payload.get("artifacts"))
    if not artifacts:
        raise RuntimeError("worker-outbox handoff missing artifacts")
    run_root = run_runtime_root(args.run_id).resolve()
    selected_root = selected_runtime_root(args).resolve()
    for artifact in artifacts:
        if not isinstance(artifact, str) or not artifact.strip():
            raise RuntimeError("worker-outbox handoff artifact must be a non-empty string")
        text = artifact.strip()
        if text.startswith("selected-folder:"):
            rel = text[len("selected-folder:"):]
            target = selected_root / rel
        else:
            target = run_root / text
        try:
            target.resolve().relative_to((selected_root if text.startswith("selected-folder:") else run_root))
        except Exception:
            raise RuntimeError(f"worker-outbox handoff artifact escapes runtime root: {text}")
        if not target.exists():
            raise RuntimeError(f"worker-outbox handoff declared missing artifact: {text}")


def fallback_child_task_id(run_id, next_role):
    role = safe_name(next_role, "role")
    return safe_artifact_stem(f"{run_id}-{role}-{uuid.uuid4().hex[:8]}")


def route_child_task_id(parent_task_id, next_role, run_id):
    role = safe_name(next_role, "role")
    if parent_task_id.startswith("primary-plan-") and next_role == "principal-product-owner":
        return safe_artifact_stem(f"principal-product-owner-{parent_task_id[len('primary-plan-'):]}")
    if parent_task_id.startswith("principal-product-owner-") and next_role == "principal-planner":
        return safe_artifact_stem(f"principal-planner-{parent_task_id[len('principal-product-owner-'):]}")
    if parent_task_id.startswith("principal-planner-") and next_role == "principal-engineer":
        return safe_artifact_stem(f"principal-engineer-{parent_task_id[len('principal-planner-'):]}")
    if parent_task_id.startswith("principal-engineer-") and next_role == "pir-initiator":
        return safe_artifact_stem(f"pir-init-{parent_task_id[len('principal-engineer-'):]}")
    if parent_task_id.startswith("pir-init-") and next_role == "product-owner":
        return safe_artifact_stem(f"po-story-{parent_task_id[len('pir-init-'):]}")
    if parent_task_id.startswith("po-story-") and next_role == "staff-engineer":
        return safe_artifact_stem(f"staff-lld-{parent_task_id[len('po-story-'):]}")
    if parent_task_id.startswith("staff-lld-") and next_role == "principal-engineer":
        return safe_artifact_stem(f"principal-review-{parent_task_id[len('staff-lld-'):]}")
    return fallback_child_task_id(run_id, next_role)


def should_write_deterministic_route(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_ROUTE_OUTBOX") != "0"
        and role == "primary-planner"
        and metadata.get("route_only") is True
        and claim_info.get("workflow_stage") == "intake"
        and claim_info.get("next_workflow_stage") == "delegated_to_primary_planner"
    )


def should_write_deterministic_ppo_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_PPO_OUTBOX") != "0"
        and role == "principal-product-owner"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "delegated_to_primary_planner"
        and claim_info.get("next_workflow_stage") == "requirement_enrichment"
    )


def should_write_deterministic_principal_planner_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_PRINCIPAL_PLANNER_OUTBOX") != "0"
        and role == "principal-planner"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "requirement_enrichment"
        and claim_info.get("next_workflow_stage") == "pii_planning"
    )


def should_write_deterministic_principal_engineer_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_PRINCIPAL_ENGINEER_OUTBOX") != "0"
        and role == "principal-engineer"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "pii_planning"
        and claim_info.get("next_workflow_stage") == "team_and_scope_design"
    )


def should_write_deterministic_pir_initiator_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_PIR_INITIATOR_OUTBOX") != "0"
        and role == "pir-initiator"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "team_and_scope_design"
        and claim_info.get("next_workflow_stage") == "pir_initiation"
    )


def should_write_deterministic_product_owner_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_PRODUCT_OWNER_OUTBOX") != "0"
        and role == "product-owner"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "pir_initiation"
        and claim_info.get("next_workflow_stage") == "story_enrichment"
    )


def should_write_deterministic_staff_engineer_handoff(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    return (
        os.environ.get("CODEFACTORY_DETERMINISTIC_STAFF_ENGINEER_OUTBOX") != "0"
        and role == "staff-engineer"
        and metadata.get("route_only") is False
        and claim_info.get("workflow_stage") == "story_enrichment"
        and claim_info.get("next_workflow_stage") == "team_lld"
    )


def is_principal_review_without_verdict(claim_info, role):
    return (
        role == "principal-engineer"
        and claim_info.get("workflow_stage") == "team_lld"
        and claim_info.get("next_workflow_stage") == "principal_technical_review"
    )


def validate_principal_review_verdict(payload, claim_info, role):
    if not is_principal_review_without_verdict(claim_info, role):
        return
    verdict = payload.get("verdict")
    allowed = {"approved", "rejected", "changes_required", "blocked"}
    if verdict not in allowed:
        raise RuntimeError("principal technical review worker-outbox missing explicit verdict: approved, rejected, changes_required, or blocked")


def write_deterministic_route_outbox(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "principal-product-owner"
    source_action = claim_info.get("required_action") or "Continue CodeFactory route-only planning."
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "delegated_to_primary_planner",
        "next_workflow_stage": "requirement_enrichment",
        "summary": f"Deterministic primary-planner route-only handoff for {args.task_id}; delegated to principal-product-owner.",
        "required_action": f"spawn_required: true. Enrich the preserved intake into bounded product requirements, assumptions, risks, and acceptance criteria for PII planning. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"],
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_ppo_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "principal-planner"
    source_action = claim_info.get("required_action") or "Continue PII-01 requirement enrichment into PII planning."
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "requirement_enrichment",
        "next_workflow_stage": "pii_planning",
        "summary": f"Deterministic principal-product-owner requirement-enrichment handoff for {args.task_id}; delegated to principal-planner with PII-01 active only.",
        "required_action": f"spawn_required: true. Create the active PII-01 plan from preserved mortgage-pricing requirements. Keep PII-01 as the only active PII, keep future PIIs provisional, define vertical slices, dependency order, acceptance gates, and validation evidence. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"],
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_principal_planner_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "principal-engineer"
    source_action = claim_info.get("required_action") or "Continue PII-01 planning into principal engineering team/scope design."
    source_artifacts = [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"]
    upstream_outbox = (claim_info.get("metadata") or {}).get("worker_outbox")
    if upstream_outbox:
        source_artifacts.append(upstream_outbox)
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "pii_planning",
        "next_workflow_stage": "team_and_scope_design",
        "summary": f"Deterministic principal-planner PII-01 planning handoff for {args.task_id}; delegated to principal-engineer with preserved task packet and provisional future PIIs.",
        "required_action": f"spawn_required: true. Perform team and scope design for active PII-01 using the preserved principal-planner task packet, upstream artifacts, acceptance criteria, and mortgage-pricing requirements. Keep PII-01 as the only active PII, keep future PIIs provisional, and do not assume completed implementation planning beyond the preserved packet. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": source_artifacts,
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_principal_engineer_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "pir-initiator"
    source_action = claim_info.get("required_action") or "Continue PII-01 team and scope design into PIR initiation."
    source_artifacts = [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"]
    upstream_outbox = (claim_info.get("metadata") or {}).get("worker_outbox")
    if upstream_outbox:
        source_artifacts.append(upstream_outbox)
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "team_and_scope_design",
        "next_workflow_stage": "pir_initiation",
        "summary": f"Deterministic principal-engineer PII-01 team/scope handoff for {args.task_id}; delegated to pir-initiator with preserved upstream planning artifacts.",
        "required_action": f"spawn_required: true. Initiate PIR for active PII-01 using the preserved principal-planner and principal-engineer task packet context, upstream artifacts, acceptance criteria, and mortgage-pricing requirements. Keep PII-01 as the only active PII, keep future PIIs provisional, and do not alter application source. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": source_artifacts,
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_pir_initiator_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "product-owner"
    source_action = claim_info.get("required_action") or "Continue PII-01 PIR initiation into product-owner story enrichment."
    source_artifacts = [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"]
    upstream_outbox = (claim_info.get("metadata") or {}).get("worker_outbox")
    if upstream_outbox:
        source_artifacts.append(upstream_outbox)
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "pir_initiation",
        "next_workflow_stage": "story_enrichment",
        "summary": f"Deterministic pir-initiator PII-01 PIR initiation handoff for {args.task_id}; delegated to product-owner with preserved upstream planning artifacts.",
        "required_action": f"spawn_required: true. Enrich the product-owner story for active PII-01 using the preserved PIR initiation, principal-engineer, principal-planner, and requirement artifacts. Keep PII-01 as the only active PII, preserve future PIIs as provisional, carry forward acceptance criteria and scope boundaries, and do not alter application source. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": source_artifacts,
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_product_owner_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "staff-engineer"
    source_action = claim_info.get("required_action") or "Continue PII-01 story enrichment into team LLD."
    source_artifacts = [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"]
    upstream_outbox = (claim_info.get("metadata") or {}).get("worker_outbox")
    if upstream_outbox:
        source_artifacts.append(upstream_outbox)
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "story_enrichment",
        "next_workflow_stage": "team_lld",
        "summary": f"Deterministic product-owner PII-01 story-enrichment handoff for {args.task_id}; delegated to staff-engineer with preserved artifacts, scopes, and acceptance criteria.",
        "required_action": f"spawn_required: true. Create the staff-engineer team LLD for active PII-01 using the preserved product-owner story context, upstream PIR/planning artifacts, acceptance criteria, and mortgage-pricing requirements. Preserve read/edit/execute scopes, keep PII-01 as the only active PII, keep future PIIs provisional, and do not alter application source. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": source_artifacts,
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_staff_engineer_handoff(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "principal-engineer"
    source_action = claim_info.get("required_action") or "Continue PII-01 team LLD into principal technical review."
    source_artifacts = [f"worker-outbox/{stem}.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}"]
    upstream_outbox = (claim_info.get("metadata") or {}).get("worker_outbox")
    if upstream_outbox:
        source_artifacts.append(upstream_outbox)
    verdict_instruction = "Write exactly one worker-outbox JSON terminal artifact with an explicit verdict field set to one of: approved, rejected, changes_required, or blocked. If approved, hand off to staff-engineer for developer-ready story; if changes are required, hand off to staff-engineer with required changes; if blocked, write a blocker with the missing input or risk. Do not exit without this verdict artifact."
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "next_role": next_role,
        "workflow_stage": "team_lld",
        "next_workflow_stage": "principal_technical_review",
        "summary": f"Deterministic staff-engineer PII-01 team LLD handoff for {args.task_id}; delegated to principal-engineer for required technical review.",
        "required_action": f"spawn_required: true. Review the bounded team-level LLD for active PII-01, approve or return required technical changes before developer-ready story creation, and preserve upstream product-owner story context, acceptance criteria, and mortgage-pricing requirements. {verdict_instruction} Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")) + ["Given principal technical review completes, when the worker writes its terminal outbox, then the outbox contains verdict equal to approved, rejected, changes_required, or blocked and no approval is synthesized by the supervisor."],
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [".agent-runtime/current/**", ".agent-dag/current/**", "docs/**"],
        "execute_scope": normalize_list(claim_info.get("execute_scope")),
        "artifacts": source_artifacts,
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "active_pii_id": "PII-01", "future_piis_provisional": True, "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file: Path):
    if not payload:
        return False
    kind = payload.get("type")
    validate_principal_review_verdict(payload, claim_info, args.role)
    artifacts = [file.relative_to(run_runtime_root(args.run_id)).as_posix()] + normalize_list(payload.get("artifacts"))
    if kind == "handoff":
        next_role = payload.get("next_role")
        if not next_role:
            raise RuntimeError("worker-outbox handoff missing next_role")
        validate_handoff_artifacts(payload, args, claim_info)
        task_id = payload.get("task_id")
        if not task_id or task_id == args.task_id:
            task_id = route_child_task_id(args.task_id, next_role, claim_info["run_id"])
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
    if should_write_deterministic_staff_engineer_handoff(claim_info, args.role):
        payload, file = write_deterministic_staff_engineer_handoff(args, claim_info)
        handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
        return
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    selected_log_path = mirror_log_marker(args, args.worker_id, summary)
    principal_review_blocked = is_principal_review_without_verdict(claim_info, args.role)
    failure_class = "stuck_subagent" if principal_review_blocked else "missing_handoff"
    failure_subclass = "principal_review_no_verdict" if principal_review_blocked else "missing_terminal_result"
    required_next_owner = "runtime-maintainer"
    recommended_strategy = "stop pilot loop; escalate to principal-engineer/runtime-maintainer with no approval synthesized" if principal_review_blocked else "restart with prior attempt context"
    terminal_summary = (
        f"principal technical review exited without verdict or handoff; {summary}; no approval synthesized"
        if principal_review_blocked
        else summary
    )
    failure_payload = {
        "type": "blocker",
        "status": "blocked",
        **({"verdict": "blocked"} if principal_review_blocked else {}),
        "failure_class": failure_class,
        "failure_subclass": failure_subclass,
        "workflow_stage": claim_info.get("workflow_stage"),
        "next_workflow_stage": claim_info.get("next_workflow_stage"),
        "summary": terminal_summary,
        "required_next_owner": required_next_owner,
        "recommended_strategy": recommended_strategy,
        "no_approval_synthesized": True,
        "task_id": args.task_id,
        "role": args.role,
        "run_id": args.run_id,
        "claim_id": claim_id,
        "worker_id": args.worker_id,
        "session_id": session_id,
        "artifacts": [f"sessions/{stem}/{args.role}.startup.json", f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}", f"selected-folder:{selected_runtime_relative(selected_log_path, args)}"],
        "created_by": "worker_supervisor_python",
    }
    write_json(outbox_path, failure_payload)
    write_json(selected_outbox_path, failure_payload)
    artifacts = [outbox_path.relative_to(run_runtime_root(args.run_id)).as_posix(), f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}", f"selected-folder:{selected_runtime_relative(selected_log_path, args)}", f"sessions/{stem}/{args.role}.startup.json"]
    if not principal_review_blocked:
        recover_missing_handoff_with_parent(conn, args, claim_info, claim_id, session_id, terminal_summary, artifacts)
        return
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,now(),%s,%s,%s::jsonb) on conflict do nothing", [f"failure-{args.task_id}-{int(time.time()*1000)}", claim_info["run_id"], args.task_id, claim_info.get("attempt") or 0, failure_class, terminal_summary, terminal_summary, recommended_strategy, json.dumps(artifacts)])
    blocked_context = {"failure_class": failure_class, "failure_subclass": failure_subclass, "workflow_stage": claim_info.get("workflow_stage"), "next_workflow_stage": claim_info.get("next_workflow_stage"), "summary": terminal_summary, "required_next_owner": required_next_owner, "terminal_artifact": artifacts[0], "selected_folder_terminal_artifact": artifacts[1], "no_approval_synthesized": True}
    conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(blocked_context), args.task_id, claim_id])
    conn.execute("update task_attempts set status='blocked', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), terminal_summary, args.task_id, claim_id])
    conn.execute("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || %s::jsonb where worker_id=%s", [json.dumps({"fallback_outbox": artifacts[0], "selected_folder_fallback_outbox": artifacts[1], "selected_folder_log": artifacts[2]}), args.worker_id])
    conn.execute("update handoffs set lifecycle_status='failed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    event_type = "principal_review_no_verdict_blocker" if principal_review_blocked else "worker_outbox_fallback_blocker"
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,%s,%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, event_type, json.dumps({"status": "blocked", "summary": terminal_summary, "failure_class": failure_class, "failure_subclass": failure_subclass, "required_next_owner": required_next_owner, "artifacts": artifacts})])
    conn.commit()


def creationflags():
    if os.name != "nt":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)


def main():
    args = parse_args()
    runtime = run_runtime_root(args.run_id)
    runtime.mkdir(parents=True, exist_ok=True)
    logs = open_logs(runtime, args.worker_id)
    child = None
    with connect() as conn:
        claim_info, claim_id, session_id = claim(conn, args, runtime)
        log_info(logs, f"claimed task attempt={claim_info.get('attempt')} claim_id={claim_id}")
        if should_write_deterministic_route(claim_info, args.role):
            payload, file = write_deterministic_route_outbox(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_route_outbox={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_ppo_handoff(claim_info, args.role):
            payload, file = write_deterministic_ppo_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_ppo_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_principal_planner_handoff(claim_info, args.role):
            payload, file = write_deterministic_principal_planner_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_principal_planner_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_principal_engineer_handoff(claim_info, args.role):
            payload, file = write_deterministic_principal_engineer_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_principal_engineer_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_pir_initiator_handoff(claim_info, args.role):
            payload, file = write_deterministic_pir_initiator_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_pir_initiator_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_product_owner_handoff(claim_info, args.role):
            payload, file = write_deterministic_product_owner_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_product_owner_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
        if should_write_deterministic_staff_engineer_handoff(claim_info, args.role):
            payload, file = write_deterministic_staff_engineer_handoff(args, claim_info)
            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
            log_info(logs, f"deterministic_staff_engineer_handoff={handled}")
            for handle in logs:
                handle.close()
            sys.exit(0)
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
            payload, file = read_outbox(runtime, args.task_id, args.worker_cwd)
            if payload:
                handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                break
            code = child.poll()
            if code is not None:
                payload, file = read_outbox(runtime, args.task_id, args.worker_cwd)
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
