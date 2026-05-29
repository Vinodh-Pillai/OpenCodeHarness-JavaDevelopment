#!/usr/bin/env python3
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
import shutil
import uuid
import traceback
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from runtime_paths import ROOT, run_runtime_root, safe_name, kill_process_tree


POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
POSTGRES_CONNECT_TIMEOUT_SECONDS = int(os.environ.get("CODEFACTORY_PG_CONNECT_TIMEOUT_SECONDS") or "5")
HEARTBEAT_SECONDS = int(int(os.environ.get("CODEFACTORY_WORKER_HEARTBEAT_MS") or "30000") / 1000)
LEASE_SECONDS = int(os.environ.get("CODEFACTORY_WORKER_LEASE_SECONDS") or "300")
OUTBOX_POLL_SECONDS = max(1, int(int(os.environ.get("CODEFACTORY_WORKER_OUTBOX_POLL_MS") or "1000") / 1000))
MISSING_OUTBOX_SECONDS = int(os.environ.get("CODEFACTORY_WORKER_MISSING_OUTBOX_SECONDS") or "900")
ROUTE_ONLY_MISSING_OUTBOX_SECONDS = int(os.environ.get("CODEFACTORY_ROUTE_ONLY_MISSING_OUTBOX_SECONDS") or "45")
SUBSTANTIVE_ROLES = {
    "primary-planner",
    "principal-product-owner",
    "principal-planner",
    "principal-engineer",
    "pir-initiator",
    "product-owner",
    "staff-engineer",
    "developer",
    "code-reviewer",
    "tester",
    "ui-tester",
    "test-lead",
    "security-reviewer",
    "database-reviewer",
    "integration-agent",
    "release-agent",
}
SUBSTANTIVE_ARTIFACT_ROOTS = (
    ".agent-runtime/current/product/",
    ".agent-runtime/current/product-owner/",
    ".agent-runtime/current/planning/",
    ".agent-runtime/current/engineering/",
    ".agent-runtime/current/staff-engineer/",
    ".agent-runtime/current/developer/",
    ".agent-runtime/current/review/",
    ".agent-runtime/current/tests/",
    ".agent-runtime/current/testing/",
    ".agent-runtime/current/ui-tests/",
    ".agent-runtime/current/security/",
    ".agent-runtime/current/integration/",
    ".agent-runtime/current/release/",
    ".agent-runtime/current/shards/",
    ".agent-runtime/current/assumptions/",
    ".agent-dag/current/",
    "product/",
    "planning/",
    "engineering/",
    "developer/",
    "tests/",
    "docs/",
)
CANONICAL_TERMINAL_ARTIFACTS = {
    ("primary-planner", "delegated_to_primary_planner"): ".agent-runtime/current/planning/primary-planner-requirement-brief.md",
    ("principal-product-owner", "requirement_enrichment"): ".agent-runtime/current/product/{pii_id}-requirement-enrichment.md",
    ("principal-planner", "pii_planning"): ".agent-runtime/current/planning/{pii_id}-active-slice-plan.md",
    ("principal-engineer", "team_and_scope_design"): ".agent-runtime/current/engineering/{pii_id}-team-scope-design.md",
    ("pir-initiator", "pir_initiation"): ".agent-runtime/current/planning/{pii_id}-pir-initiation.md",
    ("product-owner", "story_enrichment"): ".agent-runtime/current/product/{pii_id}-story-context.md",
    ("staff-engineer", "team_lld"): ".agent-runtime/current/engineering/{pii_id}-team-lld.md",
    ("principal-engineer", "principal_technical_review"): ".agent-runtime/current/engineering/{pii_id}-principal-review.md",
    ("staff-engineer", "developer_ready_story"): ".agent-runtime/current/engineering/{pii_id}-developer-ready-packet.md",
    ("developer", "implementation"): ".agent-runtime/current/developer/{pii_id}-implementation-result.md",
}
REQUIREMENT_SOURCE_PATHS = (
    ".agent-runtime/current/intake/requirement-source-index.md",
    "Mortgage Rules and Pricing Engine.md",
    "Mortgage Dynamic Pricing PII Plans.md",
    "world-class-pricing-engine/",
    "projects/",
)
# Workers start through the primary build wrapper because CodeFactory role
# catalog entries are native subagents. The bootstrap prompt carries the exact
# role contract, and explicit model routing keeps first attempts on role-local
# models while retry overrides stay on GPT-5.5.
# Do not append extra positional words after --file because opencode treats them
# as file paths.
DEFAULT_LAUNCHER_TEMPLATE = "{opencode_executable} run --agent build --dir {resolved_selected_folder} --format json Read-the-attached-CodeFactory-worker-bootstrap-file-and-follow-it-exactly --file {prompt_file}"
LAUNCHER_TEMPLATE = os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND") or DEFAULT_LAUNCHER_TEMPLATE


def connect():
    return psycopg.connect(POSTGRES_URL, row_factory=dict_row, connect_timeout=POSTGRES_CONNECT_TIMEOUT_SECONDS)


def parse_args():
    parser = argparse.ArgumentParser()
    for item in ["task_id", "role", "worker_id", "claim_id", "selected_folder", "prompt_file", "worker_cwd", "run_id"]:
        parser.add_argument(f"--{item}", required=item not in {"claim_id"})
    parser.add_argument("--model", required=False)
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


def copytree_replace(source: Path, target: Path):
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target)


def provision_selected_folder_catalog(args, logs=None):
    """Install the CodeFactory OpenCode catalog into the selected project cwd."""
    selected = Path(args.worker_cwd).resolve()
    source_project = ROOT / "project"
    source_opencode = source_project / ".opencode"
    source_config = source_project / "opencode.jsonc"
    role_file = source_opencode / "agents" / f"{args.role}.md"
    if not source_opencode.is_dir() or not source_config.is_file() or not role_file.is_file():
        raise RuntimeError(f"CodeFactory catalog missing required role agent: {args.role}")
    target_opencode = selected / ".opencode"
    copytree_replace(source_opencode, target_opencode)
    shutil.copy2(source_config, selected / "opencode.jsonc")
    source_agents_md = source_project / "AGENTS.md"
    target_agents_md = selected / "AGENTS.md"
    if source_agents_md.is_file() and not target_agents_md.exists():
        shutil.copy2(source_agents_md, target_agents_md)
    if logs:
        log_info(logs, f"provisioned selected-folder CodeFactory catalog role={args.role} target={target_opencode}")


def normalize_artifact_text(value):
    if not isinstance(value, str):
        return ""
    text = value.strip().replace("\\", "/")
    if text.startswith("selected-folder:"):
        text = text[len("selected-folder:"):]
    return text.lstrip("/")


def extract_active_pii_id(claim_info, payload=None):
    payload = payload or {}
    metadata = claim_info.get("metadata") or {}
    payload_metadata = payload.get("metadata") or {}
    values = [
        metadata.get("active_pii_id"),
        metadata.get("pii_id"),
        payload_metadata.get("active_pii_id"),
        payload_metadata.get("pii_id"),
        payload.get("terminal_artifact"),
        metadata.get("terminal_artifact"),
        claim_info.get("required_action"),
    ]
    for key in ("artifact_paths", "expected_artifacts", "artifacts", "artifacts_created", "read_scope", "acceptance_criteria"):
        value = claim_info.get(key)
        if isinstance(value, list):
            values.extend(value)
        else:
            values.append(value)
        payload_value = payload.get(key)
        if isinstance(payload_value, list):
            values.extend(payload_value)
        else:
            values.append(payload_value)
    for value in values:
        if value is None:
            continue
        match = re.search(r"\bpii[-_ ]?(\d{1,3})\b", str(value), flags=re.IGNORECASE)
        if match:
            return f"pii-{int(match.group(1)):02d}"
    return None


def is_initial_route_only(claim_info, role):
    metadata = claim_info.get("metadata") or {}
    parent_task_id = str(claim_info.get("parent_task_id") or "")
    return (
        role == "primary-planner"
        and metadata.get("route_only") is True
        and claim_info.get("workflow_stage") == "intake"
        and claim_info.get("next_workflow_stage") == "delegated_to_primary_planner"
        and "visioner" in parent_task_id
    )


def is_substantive_role(claim_info, role):
    return role in SUBSTANTIVE_ROLES and not is_initial_route_only(claim_info, role)


def selected_runtime_root(args):
    return Path(args.worker_cwd) / ".agent-runtime" / "current"


def resolve_declared_handoff_artifact(text, args):
    run_root = run_runtime_root(args.run_id).resolve()
    selected_root = Path(args.worker_cwd).resolve()
    normalized = normalize_artifact_text(text)
    if (
        text.strip().startswith("selected-folder:")
        or normalized.startswith((".agent-runtime/current/", ".agent-dag/current/"))
        or normalized.startswith(SUBSTANTIVE_ARTIFACT_ROOTS)
        or any(normalized == path or normalized.startswith(path) for path in REQUIREMENT_SOURCE_PATHS)
    ):
        return selected_root / normalized, selected_root
    return run_root / normalized, run_root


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
        try:
            shutil.move(str(file), str(archive_dir / archive_name))
        except FileNotFoundError:
            continue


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


def model_for_role(role):
    if role == "developer":
        return "local-implementation/Qwen/Qwen3.6-27B-FP8"
    if role in {
        "primary-planner",
        "principal-product-owner",
        "principal-planner",
        "principal-engineer",
        "pir-initiator",
        "product-owner",
        "staff-engineer",
        "code-reviewer",
        "tester",
        "ui-tester",
        "test-lead",
        "security-reviewer",
        "database-reviewer",
        "integration-agent",
        "release-agent",
        "runtime-maintainer",
    }:
        return "local-llm/Qwen/Qwen3.6-27B-FP8"
    return None


def split_launcher(args):
    model_override = args.model or os.environ.get("CODEFACTORY_WORKER_MODEL_OVERRIDE") or model_for_role(args.role)
    if not os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND"):
        argv = [
            resolve_opencode_executable(),
            "run",
            "--agent",
            "build",
            "--dir",
            args.worker_cwd,
            "--format",
            "json",
            f"Act as CodeFactory role {args.role}. Read the attached CodeFactory worker bootstrap file and follow it exactly. Write the required startup receipt and exactly one worker-outbox handoff, result, or blocker before exiting.",
            "--file",
            str(Path(args.prompt_file).resolve()),
        ]
        if model_override:
            argv[2:2] = ["--model", model_override]
        return argv
    template = LAUNCHER_TEMPLATE.replace("{opencode_executable}", resolve_opencode_executable()).replace("{task_id}", args.task_id).replace("{role}", args.role).replace("{selected_folder}", args.selected_folder or args.worker_cwd).replace("{resolved_selected_folder}", args.worker_cwd).replace("{prompt_file}", str(Path(args.prompt_file).resolve()))
    parts = shlex.split(template, posix=os.name != "nt")
    if "--agent" in parts:
        index = parts.index("--agent")
        if index + 1 < len(parts):
            parts[index + 1] = "build"
    if model_override and "--model" not in parts:
        insert_at = 2 if len(parts) >= 2 and parts[1] == "run" else 1
        parts[insert_at:insert_at] = ["--model", model_override]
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


def bounded_tail(path: Path, max_bytes=24000):
    try:
        if not path.is_file():
            return ""
        size = path.stat().st_size
        with path.open("rb") as handle:
            if size > max_bytes:
                handle.seek(-max_bytes, os.SEEK_END)
            data = handle.read()
        return data.decode("utf-8", errors="replace")
    except Exception as error:
        return f"<tail unavailable: {type(error).__name__}: {error}>"


def parse_opencode_json_tail(text, max_events=40):
    events = []
    final_text = ""
    last_tool = None
    last_error = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        event_type = event.get("type")
        part = event.get("part") or {}
        item = {"type": event_type, "timestamp": event.get("timestamp")}
        if event_type == "text":
            text_part = str(part.get("text") or "")
            final_text = text_part[-4000:]
            item["text_tail"] = text_part[-1000:]
        elif event_type == "tool_use":
            state = part.get("state") or {}
            item.update({"tool": part.get("tool"), "status": state.get("status")})
            if state.get("error"):
                item["error"] = str(state.get("error"))[-1000:]
                last_error = item["error"]
            output = state.get("output")
            if output:
                item["output_tail"] = str(output)[-1000:]
            last_tool = item
        elif event_type == "step_finish":
            item["reason"] = part.get("reason")
        events.append(item)
        if len(events) > max_events:
            events = events[-max_events:]
    return {
        "events_tail": events,
        "final_text_tail": final_text,
        "last_tool_event": last_tool,
        "last_error_tail": last_error,
        "machine_readable_terminal_result_seen": any(
            event.get("type") == "text" and "worker-outbox" in str(event.get("text_tail") or "")
            for event in events
        ),
    }


def git_status_tail(worker_cwd: str):
    git = shutil.which("git")
    if not git:
        return {"available": False, "summary": "git executable not found", "changed_files": []}
    try:
        completed = subprocess.run(
            [git, "-C", worker_cwd, "status", "--short", "--", "projects/eligibility-service", ".agent-runtime/current/developer"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            creationflags=creationflags(),
        )
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        return {
            "available": completed.returncode == 0,
            "returncode": completed.returncode,
            "changed_files": lines[:200],
            "stdout_tail": completed.stdout[-4000:],
            "stderr_tail": completed.stderr[-2000:],
        }
    except Exception as error:
        return {"available": False, "summary": f"git status unavailable: {type(error).__name__}: {error}", "changed_files": []}


def collect_missing_terminal_diagnostics(args):
    safe_worker = safe_artifact_stem(args.worker_id)
    log_dir = run_runtime_root(args.run_id) / "scheduler" / "logs"
    stdout_path = log_dir / f"{safe_worker}.stdout.log"
    stderr_path = log_dir / f"{safe_worker}.stderr.log"
    chat_path = log_dir / f"{safe_worker}.chat.log"
    stdout_tail = bounded_tail(stdout_path)
    stderr_tail = bounded_tail(stderr_path, 12000)
    chat_tail = bounded_tail(chat_path, 12000)
    return {
        "stdout_log": f"scheduler/logs/{stdout_path.name}",
        "stderr_log": f"scheduler/logs/{stderr_path.name}",
        "chat_log": f"scheduler/logs/{chat_path.name}",
        "stdout_tail": stdout_tail[-12000:],
        "stderr_tail": stderr_tail[-6000:],
        "chat_tail": chat_tail[-6000:],
        "opencode_json": parse_opencode_json_tail(stdout_tail),
        "git_status": git_status_tail(args.worker_cwd),
    }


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


def output_log_size(logs):
    total = 0
    for handle in logs[:2]:
        try:
            handle.flush()
            total += Path(handle.name).stat().st_size
        except OSError:
            pass
    return total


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
    session_payload = {"task_id": args.task_id, "canonical_task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "delegate_role": args.role, "active_persona": args.role, "selected_folder": args.selected_folder, "resolved_selected_folder": args.worker_cwd, "status": "running", "claim_id": claim_id, "worker_id": args.worker_id, "session_id": session_id, "attempt": row["attempt"], "heartbeat_owner": "worker_supervisor_python", "source_of_truth": "postgres"}
    startup_payload = {"task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "delegate_role": args.role, "active_persona": args.role, "persona_matches_role": True, "launch_agent_arg": args.role, "status": "started", "worker_outbox_path": f".agent-runtime/current/worker-outbox/{stem}.json", "stop_condition": "worker_outbox_handoff_result_or_blocker", "created_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    session_path = runtime / "sessions" / stem / f"{args.role}.json"
    startup_path = runtime / "sessions" / stem / f"{args.role}.startup.json"
    selected_session_path = selected_runtime_root(args) / "sessions" / stem / f"{args.role}.json"
    selected_startup_path = selected_runtime_root(args) / "sessions" / stem / f"{args.role}.startup.json"
    write_json(session_path, session_payload)
    write_json(startup_path, startup_payload)
    write_json(selected_session_path, session_payload)
    write_json(selected_startup_path, startup_payload)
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


def record_output_progress(conn, args, claim_id, output_size):
    progress = json.dumps({"last_output_size": output_size})
    conn.execute("update task_attempts set last_progress_at=now(), bounded_logs=%s where task_id=%s and claim_id=%s", [progress, args.task_id, claim_id])
    conn.execute("update tasks set updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{last_progress_at}', to_jsonb(now()::text), true) where task_id=%s and claim_id=%s", [args.task_id, claim_id])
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


def clear_stale_outbox(runtime: Path, task_id, worker_cwd=None):
    stem = safe_artifact_stem(task_id)
    paths = [runtime / "worker-outbox" / f"{stem}.json"]
    if worker_cwd:
        paths.extend([
            Path(worker_cwd) / ".agent-runtime" / "current" / "worker-outbox" / f"{stem}.json",
            Path(worker_cwd) / "worker-outbox" / f"{stem}.json",
        ])
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except TypeError:
            if path.exists():
                path.unlink()


def normalize_list(value):
    return value if isinstance(value, list) else []


def validate_handoff_artifacts(payload, args, claim_info):
    artifacts = normalize_list(payload.get("artifacts"))
    if not artifacts:
        raise RuntimeError("worker-outbox handoff missing artifacts")
    for artifact in artifacts:
        if not isinstance(artifact, str) or not artifact.strip():
            raise RuntimeError("worker-outbox handoff artifact must be a non-empty string")
        text = artifact.strip()
        target, root = resolve_declared_handoff_artifact(text, args)
        try:
            target.resolve().relative_to(root)
        except Exception:
            raise RuntimeError(f"worker-outbox handoff artifact escapes runtime root: {text}")
        if not target.exists():
            raise RuntimeError(f"worker-outbox handoff declared missing artifact: {text}")


def canonical_terminal_artifact(args, claim_info, payload=None):
    template = CANONICAL_TERMINAL_ARTIFACTS.get((args.role, claim_info.get("next_workflow_stage") or claim_info.get("workflow_stage") or ""))
    if not template:
        return None
    if "{pii_id}" not in template:
        return template
    pii_id = extract_active_pii_id(claim_info, payload)
    if not pii_id:
        raise RuntimeError(f"cannot determine active PII id for canonical terminal artifact for {args.role}")
    return template.format(pii_id=pii_id)


def require_canonical_terminal_artifact(payload, args, claim_info):
    expected = canonical_terminal_artifact(args, claim_info, payload)
    if not expected:
        return
    terminal_artifact = normalize_artifact_text(payload.get("terminal_artifact"))
    if terminal_artifact != expected:
        raise RuntimeError(f"terminal_artifact must be canonical for {args.role}: expected {expected}, got {terminal_artifact or '<missing>'}")
    artifacts_created = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts_created"))]
    artifacts = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts"))]
    if expected not in artifacts_created:
        raise RuntimeError(f"artifacts_created must include canonical terminal artifact: {expected}")
    if expected not in artifacts:
        raise RuntimeError(f"handoff artifacts must include canonical terminal artifact: {expected}")


def selected_artifact_exists(path_text, args):
    text = normalize_artifact_text(path_text)
    if not text:
        return False
    selected = Path(args.worker_cwd).resolve()
    target = (selected / text).resolve()
    try:
        target.relative_to(selected)
    except Exception:
        return False
    return target.exists()


def write_handoff_packet(args, claim_info, task_id, next_role, workflow_stage, next_workflow_stage, spawn_required, payload, artifacts, file):
    handoff_id = payload.get("handoff_id") or f"handoff-{task_id}"
    packet_rel = f"handoffs/pending/{safe_artifact_stem(task_id)}.json"
    selected_packet_rel = f".agent-runtime/current/{packet_rel}"
    run_packet = run_runtime_root(args.run_id) / packet_rel
    selected_packet = selected_runtime_root(args) / packet_rel
    terminal_artifact = normalize_artifact_text(payload.get("terminal_artifact"))
    packet = {
        "type": "handoff_packet",
        "handoff_id": handoff_id,
        "run_id": claim_info["run_id"],
        "parent_task_id": args.task_id,
        "task_id": task_id,
        "from_agent": args.role,
        "to_agent": next_role,
        "workflow_stage": workflow_stage,
        "next_workflow_stage": next_workflow_stage,
        "spawn_required": spawn_required,
        "worker_outbox": file.relative_to(run_runtime_root(args.run_id)).as_posix(),
        "selected_folder_worker_outbox": f".agent-runtime/current/worker-outbox/{safe_artifact_stem(args.task_id)}.json",
        "terminal_artifact": terminal_artifact,
        "artifacts": artifacts,
        "artifacts_created": [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts_created"))],
        "inputs_read": [normalize_artifact_text(item) for item in normalize_list(payload.get("inputs_read"))],
        "source_citations": [normalize_artifact_text(item) for item in normalize_list(payload.get("source_citations"))],
        "role_decisions": normalize_list(payload.get("role_decisions")),
        "acceptance_criteria": normalize_list(payload.get("acceptance_criteria")),
        "read_scope": normalize_list(payload.get("read_scope")),
        "edit_scope": normalize_list(payload.get("edit_scope")),
        "execute_scope": normalize_list(payload.get("execute_scope")),
        "required_action": payload.get("required_action") or payload.get("summary") or "Continue valid CodeFactory handoff.",
        "pickup_instructions": "Read this handoff packet first, then read terminal_artifact before doing role work.",
    }
    write_json(run_packet, packet)
    write_json(selected_packet, packet)
    return handoff_id, packet_rel, selected_packet_rel, packet


def validate_substantive_outbox(payload, args, claim_info, file: Path):
    payload_role = payload.get("role") or (payload.get("metadata") or {}).get("role")
    if payload_role and payload_role != args.role:
        raise RuntimeError(f"worker-outbox role mismatch: expected {args.role}, got {payload_role}")
    if not is_substantive_role(claim_info, args.role):
        return
    metadata = claim_info.get("metadata") or {}
    if metadata.get("route_only") is True or payload.get("route_only") is True or (payload.get("metadata") or {}).get("route_only") is True:
        raise RuntimeError("route_only is allowed only for initial visioner -> primary-planner intake routing")
    payload_metadata = payload.get("metadata") or {}
    if (
        (payload_metadata.get("generated_by") == "worker_supervisor_python" or payload.get("created_by") == "worker_supervisor_python")
        and not payload_metadata.get("transport_recovery_only")
    ):
        raise RuntimeError("substantive role output cannot be generated by worker_supervisor_python")
    inputs_read = [normalize_artifact_text(item) for item in normalize_list(payload.get("inputs_read"))]
    artifacts_created = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts_created"))]
    artifacts = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts"))]
    citations = [normalize_artifact_text(item) for item in normalize_list(payload.get("source_citations"))]
    terminal_artifact = normalize_artifact_text(payload.get("terminal_artifact"))
    transport_recovery_only = payload_metadata.get("transport_recovery_only") is True
    if not inputs_read:
        raise RuntimeError("substantive worker-outbox missing inputs_read")
    if not artifacts_created:
        raise RuntimeError("substantive worker-outbox missing artifacts_created")
    if not citations:
        raise RuntimeError("substantive worker-outbox missing source_citations")
    if not normalize_list(payload.get("role_decisions")):
        raise RuntimeError("substantive worker-outbox missing role_decisions")
    if args.role == "developer" and not payload.get("implementation_target"):
        raise RuntimeError("developer worker-outbox missing implementation_target")
    if not terminal_artifact:
        raise RuntimeError("substantive worker-outbox missing terminal_artifact")
    outbox_rel = f"worker-outbox/{safe_artifact_stem(args.task_id)}.json"
    if terminal_artifact == outbox_rel:
        raise RuntimeError("terminal_artifact must be a substantive artifact, not the worker-outbox file")
    if not any(item == terminal_artifact for item in artifacts_created):
        if not (transport_recovery_only and any(item == terminal_artifact for item in artifacts)):
            raise RuntimeError("terminal_artifact must be listed in artifacts_created")
    substantive_artifacts = artifacts_created + (artifacts if transport_recovery_only else [])
    if all(item == outbox_rel or item.startswith("worker-outbox/") for item in substantive_artifacts):
        raise RuntimeError("artifacts_created must include a substantive role artifact outside worker-outbox")
    if not any(item.startswith(SUBSTANTIVE_ARTIFACT_ROOTS) for item in substantive_artifacts):
        raise RuntimeError("artifacts_created must include a role-owned planning/product/engineering/developer/test artifact")
    require_canonical_terminal_artifact(payload, args, claim_info)
    if not selected_artifact_exists(terminal_artifact, args):
        raise RuntimeError(f"terminal_artifact does not exist in selected folder: {terminal_artifact}")
    if args.role in {"primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "product-owner", "staff-engineer", "developer"}:
        source_evidence = inputs_read + citations
        raw_payload_text = json.dumps(payload).lower()
        if transport_recovery_only:
            terminal_text = selected_artifact_text(terminal_artifact, args)
            if terminal_text:
                source_evidence.append(terminal_text)
        if not any(
            item == ".agent-runtime/current/intake/requirement-source-index.md"
            or item.startswith(".agent-runtime/current/intake/requirement-source-index.md:")
            or item.endswith("requirement-source-index.md")
            or "requirement-source-index.md:" in item
            for item in source_evidence
        ) and "requirement-source-index.md" not in raw_payload_text:
            raise RuntimeError("substantive role output must cite the requirement-source index")
        if not any(item.startswith(REQUIREMENT_SOURCE_PATHS) or item == path or path in item for item in source_evidence for path in REQUIREMENT_SOURCE_PATHS):
            raise RuntimeError("substantive role output must cite actual requirement or project source files")
    validate_role_specific_substance(payload, args, claim_info)


def selected_artifact_text(path_text, args):
    text = normalize_artifact_text(path_text)
    if not text:
        return ""
    selected = Path(args.worker_cwd).resolve()
    target = (selected / text).resolve()
    try:
        target.relative_to(selected)
    except Exception:
        return ""
    if not target.exists() or not target.is_file():
        return ""
    return target.read_text(encoding="utf-8", errors="replace")


def validate_role_specific_substance(payload, args, claim_info):
    terminal_text = selected_artifact_text(payload.get("terminal_artifact"), args).lower()
    evidence_text = f"{json.dumps(payload).lower()}\n{terminal_text}"
    if args.role == "principal-product-owner" and payload.get("type") == "handoff":
        required = ["requirement", "acceptance", "scope"]
        if not all(item in evidence_text for item in required):
            raise RuntimeError("principal-product-owner handoff must contain requirement enrichment, acceptance criteria, and scope evidence")
    if args.role == "principal-planner" and payload.get("type") == "handoff":
        for item in ["pii-01", "slice", "dependency"]:
            if item not in evidence_text:
                raise RuntimeError("principal-planner handoff must contain PII-01 slice and dependency planning evidence")
    if args.role == "staff-engineer" and payload.get("type") == "handoff":
        if "developer" in str(payload.get("next_role", "")).lower():
            required_groups = [
                ("implementation_model", "implementation model"),
                ("validation", "validate", "test", "check"),
                ("edit_scope", "edit scope", "required edit scope"),
                ("expected", "expected developer artifacts", "required outputs"),
            ]
            terminal_packet_text = selected_artifact_text(payload.get("terminal_artifact"), args).lower()
            for group in required_groups:
                if not any(item in evidence_text for item in group) and not any(item in terminal_packet_text for item in group):
                    raise RuntimeError("staff-engineer developer handoff missing developer-ready packet constraints")
    if args.role == "developer" and payload.get("type") != "blocker":
        required_groups = [
            ("files_changed", "files changed", "changed files", "files changed in this retry"),
            ("validation", "validated", "validation command", "test results"),
            ("implementation_target", "implementation target", "implementation evidence", "implementation result", "implementation complete"),
        ]
        for group in required_groups:
            if not any(item in evidence_text for item in group):
                raise RuntimeError("developer output missing implementation evidence")


def block_invalid_outbox(conn, args, claim_info, claim_id, session_id, reason, payload=None):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    blocker_path = run_runtime_root(args.run_id) / "blockers" / f"{stem}.invalid-outbox.json"
    selected_blocker_path = selected_runtime_root(args) / "blockers" / f"{stem}.invalid-outbox.json"
    selected_log_path = mirror_log_marker(args, args.worker_id, f"invalid worker-outbox rejected: {reason}")
    blocker_rel = blocker_path.relative_to(run_runtime_root(args.run_id)).as_posix()
    selected_blocker_rel = selected_runtime_relative(selected_blocker_path, args)
    artifacts = [
        outbox_path.relative_to(run_runtime_root(args.run_id)).as_posix(),
        f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}",
        blocker_rel,
        f"selected-folder:{selected_blocker_rel}",
        f"selected-folder:{selected_runtime_relative(selected_log_path, args)}",
        f"sessions/{stem}/{args.role}.startup.json",
    ]
    summary = f"worker-outbox rejected before enqueue: {reason}"
    blocker_payload = {
        "type": "blocker",
        "status": "blocked",
        "failure_class": "invalid_handoff_artifact",
        "failure_subclass": "missing_substantive_artifact",
        "summary": summary,
        "task_id": args.task_id,
        "role": args.role,
        "run_id": args.run_id,
        "claim_id": claim_id,
        "worker_id": args.worker_id,
        "session_id": session_id,
        "workflow_stage": claim_info.get("workflow_stage"),
        "next_workflow_stage": claim_info.get("next_workflow_stage"),
        "required_next_owner": "runtime-maintainer",
        "recommended_strategy": "repair role artifact generation; requeue only after substantive terminal artifact contract is enforced",
        "no_approval_synthesized": True,
        "artifacts": artifacts[1:],
        "artifacts_created": [blocker_rel],
        "terminal_artifact": blocker_rel,
        "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}",
        "rejected_payload_type": (payload or {}).get("type") if isinstance(payload, dict) else None,
        "created_by": "worker_supervisor_python",
    }
    if is_principal_review_without_verdict(claim_info, args.role):
        blocker_payload["verdict"] = "blocked"
    write_json(outbox_path, blocker_payload)
    write_json(selected_outbox_path, blocker_payload)
    write_json(blocker_path, blocker_payload)
    write_json(selected_blocker_path, blocker_payload)
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,now(),%s,%s,%s::jsonb) on conflict do nothing", [f"failure-{args.task_id}-{int(time.time()*1000)}", claim_info["run_id"], args.task_id, claim_info.get("attempt") or 0, "invalid_handoff_artifact", summary, summary, blocker_payload["recommended_strategy"], json.dumps(artifacts)])
    blocked_context = {"failure_class": "invalid_handoff_artifact", "failure_subclass": "missing_substantive_artifact", "workflow_stage": claim_info.get("workflow_stage"), "next_workflow_stage": claim_info.get("next_workflow_stage"), "summary": summary, "required_next_owner": "runtime-maintainer", "terminal_artifact": blocker_rel, "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}", "no_approval_synthesized": True}
    conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(blocked_context), args.task_id, claim_id])
    conn.execute("update task_attempts set status='blocked', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), summary, args.task_id, claim_id])
    conn.execute("update worker_processes set status='invalid_outbox_rejected', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || %s::jsonb where worker_id=%s", [json.dumps({"fallback_outbox": artifacts[0], "selected_folder_fallback_outbox": artifacts[1], "selected_folder_log": artifacts[2]}), args.worker_id])
    conn.execute("update handoffs set lifecycle_status='failed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_rejected',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"status": "blocked", "summary": summary, "failure_class": "invalid_handoff_artifact", "artifacts": artifacts})])
    conn.commit()
    return True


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
    return is_initial_route_only(claim_info, role)


def write_initial_route_terminal_artifact(args, claim_info):
    expected = CANONICAL_TERMINAL_ARTIFACTS.get((args.role, claim_info.get("next_workflow_stage") or ""))
    if not expected:
        return None
    target = Path(args.worker_cwd).resolve() / expected
    target.parent.mkdir(parents=True, exist_ok=True)
    handoff_path = (claim_info.get("metadata") or {}).get("handoff_packet_path") or ""
    content = "\n".join([
        f"# Primary Planner Intake Dispatch - {args.run_id}",
        "",
        f"task_id: {args.task_id}",
        f"role: {args.role}",
        "workflow_stage: intake",
        "next_workflow_stage: delegated_to_primary_planner",
        "health: deterministic_route_only_dispatch",
        "",
        "## Evidence",
        f"- Handoff packet: {handoff_path or 'metadata.handoff_packet_path missing'}",
        "- Route-only is allowed only for the initial Visioner to primary-planner intake task.",
        "- No mortgage application code was inspected or changed by the supervisor.",
        "",
        "## Next Action",
        "- Spawn principal-product-owner with route_only=false.",
        "- Receiver must read its task-owned handoff packet first and produce the canonical requirement-enrichment artifact for the active PII.",
        "",
    ])
    target.write_text(content, encoding="utf-8")
    return expected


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


def read_approved_principal_review(args, claim_info):
    if not is_principal_review_without_verdict(claim_info, args.role):
        return None
    review_rel = canonical_terminal_artifact(args, {**claim_info, "next_workflow_stage": "principal_technical_review"})
    if not review_rel:
        return None
    review_path = Path(args.worker_cwd).resolve() / review_rel
    if not review_path.exists() or not review_path.is_file():
        return None
    try:
        text = review_path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return None
    verdict = None
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.lower().startswith("verdict:"):
            verdict = stripped.split(":", 1)[1].strip().lower()
            break
    if verdict != "approved":
        return None
    return review_rel


def write_principal_review_transport_outbox(args, claim_info, claim_id, session_id, summary):
    review_rel = read_approved_principal_review(args, claim_info)
    if not review_rel:
        return None, None
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "staff-engineer"
    payload = {
        "role": args.role,
        "type": "handoff",
        "verdict": "approved",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"]),
        "run_id": args.run_id,
        "parent_task_id": args.task_id,
        "next_role": next_role,
        "workflow_stage": "principal_technical_review",
        "next_workflow_stage": "developer_ready_story",
        "team_id": "wcpe",
        "spawn_required": True,
        "summary": f"spawn_required: true. Principal review artifact has exact approved verdict; supervisor generated transport outbox after missing worker-outbox. Source: {summary}",
        "required_action": "spawn_required: true. Read the approved principal review and produce the PII-01 Staff Engineer developer-ready packet for eligibility-service only.",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")) or [
            "Given the Principal Engineer approved PII-01 LLD, when Staff Engineer resumes, then a developer-ready packet is produced for PII-01 only.",
            "Given scenario-service is upstream evidence, when the packet defines edit scope, then scenario-service remains read-only and implementation is bounded to projects/eligibility-service/.",
        ],
        "read_scope": [
            review_rel,
            ".agent-runtime/current/engineering/pii-01-team-lld.md",
            ".agent-runtime/current/product/pii-01-story-context.md",
            ".agent-runtime/current/engineering/pii-01-team-scope-design.md",
            ".agent-runtime/current/planning/pii-01-active-slice-plan.md",
        ],
        "edit_scope": [
            ".agent-runtime/current/engineering/",
            ".agent-runtime/current/sessions/",
            ".agent-runtime/current/worker-outbox/",
        ],
        "execute_scope": [],
        "artifacts": [review_rel],
        "artifacts_created": [review_rel],
        "terminal_artifact": review_rel,
        "inputs_read": [
            normalize_artifact_text((claim_info.get("metadata") or {}).get("handoff_packet_path")),
            review_rel,
        ],
        "source_citations": [
            f"{review_rel}:7-11",
            f"{review_rel}:94-108",
        ],
        "role_decisions": [
            "Accepted existing Principal Engineer artifact because it contains exact verdict: approved.",
            "Generated only the missing transport outbox; no approval content was synthesized by supervisor.",
            "Returned to Staff Engineer for developer_ready_story rather than handing directly to Developer.",
        ],
        "metadata": {
            "generated_by": "worker_supervisor_python",
            "transport_recovery_only": True,
            "source_review_artifact": review_rel,
            "claim_id": claim_id,
            "session_id": session_id,
        },
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def write_deterministic_route_outbox(args, claim_info):
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    next_role = "principal-product-owner"
    source_action = claim_info.get("required_action") or "Continue CodeFactory route-only planning."
    selected_log_path = mirror_log_marker(args, args.worker_id, "deterministic route-only fast path used after catalog provisioning; no child OpenCode process launched")
    terminal_artifact = write_initial_route_terminal_artifact(args, claim_info)
    artifacts = [
        f"worker-outbox/{stem}.json",
        f"sessions/{stem}/{args.role}.startup.json",
        f"selected-folder:.agent-runtime/current/worker-outbox/{stem}.json",
        f"selected-folder:.agent-runtime/current/{selected_runtime_relative(selected_log_path, args)}",
    ]
    if terminal_artifact:
        artifacts.append(terminal_artifact)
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
        "artifacts": artifacts,
        "artifacts_created": [terminal_artifact] if terminal_artifact else [],
        "terminal_artifact": terminal_artifact or "",
        "inputs_read": [normalize_artifact_text((claim_info.get("metadata") or {}).get("handoff_packet_path"))] if (claim_info.get("metadata") or {}).get("handoff_packet_path") else [],
        "source_citations": [normalize_artifact_text((claim_info.get("metadata") or {}).get("handoff_packet_path"))] if (claim_info.get("metadata") or {}).get("handoff_packet_path") else [],
        "role_decisions": ["Initial route-only intake dispatch delegated to principal-product-owner; downstream route_only=false."],
        "spawn_required": True,
        "metadata": {"route_only": False, "task_category": "planning", "generated_by": "worker_supervisor_python"},
    }
    write_json(outbox_path, payload)
    write_json(selected_outbox_path, payload)
    return payload, outbox_path


def handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file: Path):
    if not payload:
        return False
    kind = payload.get("type")
    validate_principal_review_verdict(payload, claim_info, args.role)
    validate_substantive_outbox(payload, args, claim_info, file)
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
        spawn_required = payload.get("spawn_required") is not False
        handoff_id, packet_rel, selected_packet_rel, packet = write_handoff_packet(args, claim_info, task_id, next_role, workflow_stage, next_workflow_stage, spawn_required, payload, artifacts, file)
        metadata = {"source_of_truth": "postgres", "worker_outbox": artifacts[0], "handoff_id": handoff_id, "handoff_packet_path": selected_packet_rel, "runtime_handoff_packet_path": packet_rel, "terminal_artifact": packet["terminal_artifact"], "artifacts_created": packet["artifacts_created"], "inputs_read": packet["inputs_read"], "source_citations": packet["source_citations"], "delegated_by": args.role, **(payload.get("metadata") or {})}
        # spawn_required:false is a parent-return resume, not a new child task.
        if not spawn_required:
            parent_task_id = claim_info.get("parent_task_id") or payload.get("parent_task_id")
            if not parent_task_id:
                raise RuntimeError("parent-return handoff requires parent_task_id")
            parent = conn.execute("select * from tasks where task_id=%s and run_id=%s limit 1", [parent_task_id, claim_info["run_id"]]).fetchone()
            if not parent:
                raise RuntimeError(f"parent-return target not found: {parent_task_id}")
            parent = dict(parent)
            if next_role != parent.get("role"):
                raise RuntimeError(f"parent-return to_agent must equal immediate parent role {parent.get('role')}")
            if parent.get("status") not in {"handoff", "review", "blocked", "retrying", "ready"}:
                raise RuntimeError(f"parent-return target is not resumable: {parent.get('status')}")
            lock_id = f"parent-return-{uuid.uuid4()}"
            lock_row = conn.execute(
                "insert into parent_return_locks(lock_id, run_id, parent_task_id, child_task_id, role, workflow_stage, artifact_path, owner_worker_id, owner_session_id, lease_expires_at) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,now()+interval '10 minutes') on conflict (parent_task_id, workflow_stage, artifact_path) where status='active' do nothing returning *",
                [lock_id, claim_info["run_id"], parent_task_id, args.task_id, args.role, workflow_stage, packet["terminal_artifact"], args.worker_id, session_id],
            ).fetchone()
            if not lock_row:
                raise RuntimeError("duplicate active parent-return lock for parent/workflow/artifact")
            parent_metadata = parent.get("metadata") or {}
            if isinstance(parent_metadata, str):
                try:
                    parent_metadata = json.loads(parent_metadata)
                except Exception:
                    parent_metadata = {}
            return_context = {
                "lock_id": lock_id,
                "parent_task_id": parent_task_id,
                "child_task_id": args.task_id,
                "child_role": args.role,
                "returning_worker_id": args.worker_id,
                "return_artifact": packet["terminal_artifact"],
                "resume_stage": "parent_return_resume",
                "terminal_artifact": packet["terminal_artifact"],
                "worker_outbox": artifacts[0],
                "handoff_packet_path": selected_packet_rel,
                "runtime_handoff_packet_path": packet_rel,
                "summary": payload.get("summary") or "Child returned evidence to parent.",
                "active_pii_id": metadata.get("active_pii_id") or parent_metadata.get("active_pii_id"),
                "cohort_id": metadata.get("cohort_id") or parent_metadata.get("cohort_id"),
            }
            resumed_action = f"Resume from parent_return_context. Read return_artifact={packet['terminal_artifact']} and handoff_packet_path={selected_packet_rel}. " + (parent.get("required_action") or "Continue parent task.")
            conn.execute("update tasks set status='done', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, updated_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
            conn.execute("update task_attempts set status='done', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), payload.get("summary") or "worker-outbox parent return accepted", args.task_id, claim_id])
            conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, spawn_required=true, required_action=%s, metadata=metadata || %s::jsonb, updated_at=now() where task_id=%s and run_id=%s", [resumed_action, json.dumps({"parent_return_context": return_context, "resumed_from_child_task_id": args.task_id}), parent_task_id, claim_info["run_id"]])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_parent_return',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps(return_context)])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'parent_task_requeued_from_return',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], parent_task_id, json.dumps(return_context)])
            conn.execute("update parent_return_locks set status='completed', updated_at=now() where lock_id=%s", [lock_id])
            conn.execute("update worker_processes set status='stopped', stopped_at=now(), exit_code=0 where worker_id=%s", [args.worker_id])
            conn.execute("update handoffs set lifecycle_status='processed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
            conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
            conn.commit()
            return True
        retry_text = "\n".join([str(task_id), str(required_action), json.dumps(metadata)])
        if "retry_model_override" in retry_text or "model_override" in retry_text or "-retry-" in str(task_id):
            metadata["retry_model_override"] = str(metadata.get("retry_model_override") or "openai/gpt-5.5")
            metadata.setdefault("retry_context", {"summary": "retry override inferred from worker handoff", "model_override": metadata["retry_model_override"]})
        required_action = f"Read handoff_packet_path={selected_packet_rel} first. Then read terminal_artifact={packet['terminal_artifact']}. {required_action}"
        conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,%s) on conflict (task_id) do update set status=case when tasks.status in ('ready','retrying') then 'ready' else tasks.status end, metadata=tasks.metadata || excluded.metadata, required_action=excluded.required_action, updated_at=now()", [task_id, claim_info["run_id"], args.task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, next_role, args.selected_folder or args.worker_cwd, workflow_stage, next_workflow_stage, json.dumps(normalize_list(payload.get("read_scope"))), json.dumps(normalize_list(payload.get("edit_scope"))), json.dumps(normalize_list(payload.get("execute_scope"))), required_action, json.dumps(acceptance), int(payload.get("max_retries") or claim_info.get("max_retries") or 10), json.dumps(metadata), spawn_required])
        conn.execute("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'pending',%s,%s,%s::jsonb,%s) on conflict (handoff_id) do update set lifecycle_status=case when handoffs.lifecycle_status in ('pending','claimed') then handoffs.lifecycle_status else excluded.lifecycle_status end, payload=excluded.payload, spawn_required=excluded.spawn_required", [handoff_id, claim_info["run_id"], task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, args.role, next_role, workflow_stage, next_workflow_stage, json.dumps({**payload, "from_agent": args.role, "to_agent": next_role, "task_id": task_id, "parent_task_id": args.task_id, "run_id": claim_info["run_id"], "spawn_required": spawn_required, "handoff_packet_path": selected_packet_rel, "runtime_handoff_packet_path": packet_rel}), spawn_required])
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
    payload, file = write_principal_review_transport_outbox(args, claim_info, claim_id, session_id, summary)
    if payload:
        return handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
    diagnostics = collect_missing_terminal_diagnostics(args)
    code_changes_detected = bool((diagnostics.get("git_status") or {}).get("changed_files"))
    stem = safe_artifact_stem(args.task_id)
    outbox_path = run_runtime_root(args.run_id) / "worker-outbox" / f"{stem}.json"
    selected_outbox_path = selected_runtime_root(args) / "worker-outbox" / f"{stem}.json"
    blocker_path = run_runtime_root(args.run_id) / "blockers" / f"{stem}.missing-terminal-result.json"
    selected_blocker_path = selected_runtime_root(args) / "blockers" / f"{stem}.missing-terminal-result.json"
    selected_log_path = mirror_log_marker(args, args.worker_id, summary)
    blocker_rel = blocker_path.relative_to(run_runtime_root(args.run_id)).as_posix()
    selected_blocker_rel = selected_runtime_relative(selected_blocker_path, args)
    principal_review_blocked = is_principal_review_without_verdict(claim_info, args.role)
    failure_class = "stuck_subagent" if principal_review_blocked else "missing_handoff"
    failure_subclass = "principal_review_no_verdict" if principal_review_blocked else ("developer_evidence_finalization_required" if code_changes_detected and args.role == "developer" else "missing_terminal_result")
    required_next_owner = "runtime-maintainer"
    recommended_strategy = "stop pilot loop; escalate to principal-engineer/runtime-maintainer with no approval synthesized" if principal_review_blocked else ("enqueue a narrow Developer evidence-finalizer: inspect existing changes and captured stdout/stderr/tool events, run only declared validation, then write implementation result and worker-outbox or concrete blocker" if code_changes_detected and args.role == "developer" else "restart with prior attempt context")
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
        "code_changes_detected": code_changes_detected,
        "diagnostics": diagnostics,
        "task_id": args.task_id,
        "role": args.role,
        "run_id": args.run_id,
        "claim_id": claim_id,
        "worker_id": args.worker_id,
        "session_id": session_id,
        "artifacts": [f"worker-outbox/{stem}.json", f"sessions/{stem}/{args.role}.startup.json", blocker_rel, f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}", f"selected-folder:{selected_blocker_rel}", f"selected-folder:{selected_runtime_relative(selected_log_path, args)}"],
        "artifacts_created": [blocker_rel],
        "terminal_artifact": blocker_rel,
        "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}",
        "created_by": "worker_supervisor_python",
    }
    write_json(outbox_path, failure_payload)
    write_json(selected_outbox_path, failure_payload)
    write_json(blocker_path, failure_payload)
    write_json(selected_blocker_path, failure_payload)
    artifacts = [outbox_path.relative_to(run_runtime_root(args.run_id)).as_posix(), blocker_rel, f"selected-folder:{selected_runtime_relative(selected_outbox_path, args)}", f"selected-folder:{selected_blocker_rel}", f"selected-folder:{selected_runtime_relative(selected_log_path, args)}", f"sessions/{stem}/{args.role}.startup.json"]
    if not principal_review_blocked:
        failure_class = "missing_handoff"
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,now(),%s,%s,%s::jsonb) on conflict do nothing", [f"failure-{args.task_id}-{int(time.time()*1000)}", claim_info["run_id"], args.task_id, claim_info.get("attempt") or 0, failure_class, terminal_summary, terminal_summary, recommended_strategy, json.dumps(artifacts)])
    blocked_context = {"failure_class": failure_class, "failure_subclass": failure_subclass, "workflow_stage": claim_info.get("workflow_stage"), "next_workflow_stage": claim_info.get("next_workflow_stage"), "summary": terminal_summary, "required_next_owner": required_next_owner, "terminal_artifact": blocker_rel, "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}", "no_approval_synthesized": True, "code_changes_detected": code_changes_detected, "diagnostics": {"stdout_log": diagnostics.get("stdout_log"), "stderr_log": diagnostics.get("stderr_log"), "chat_log": diagnostics.get("chat_log"), "opencode_json": diagnostics.get("opencode_json"), "git_status": diagnostics.get("git_status")}}
    conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(blocked_context), args.task_id, claim_id])
    conn.execute("update task_attempts set status='blocked', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), terminal_summary, args.task_id, claim_id])
    conn.execute("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || %s::jsonb where worker_id=%s", [json.dumps({"fallback_outbox": artifacts[0], "selected_folder_fallback_outbox": artifacts[1], "selected_folder_log": artifacts[2], "diagnostics": {"stdout_log": diagnostics.get("stdout_log"), "stderr_log": diagnostics.get("stderr_log"), "chat_log": diagnostics.get("chat_log"), "opencode_json": diagnostics.get("opencode_json"), "git_status": diagnostics.get("git_status")}}), args.worker_id])
    conn.execute("update handoffs set lifecycle_status='failed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    event_type = "principal_review_no_verdict_blocker" if principal_review_blocked else "worker_outbox_fallback_blocker"
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,%s,%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, event_type, json.dumps({"status": "blocked", "summary": terminal_summary, "failure_class": failure_class, "failure_subclass": failure_subclass, "required_next_owner": required_next_owner, "artifacts": artifacts, "code_changes_detected": code_changes_detected, "diagnostics": {"stdout_log": diagnostics.get("stdout_log"), "stderr_log": diagnostics.get("stderr_log"), "chat_log": diagnostics.get("chat_log"), "opencode_json": diagnostics.get("opencode_json"), "git_status": diagnostics.get("git_status")}})])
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
    try:
        with connect() as conn:
            claim_info, claim_id, session_id = claim(conn, args, runtime)
            log_info(logs, f"claimed task attempt={claim_info.get('attempt')} claim_id={claim_id}")
            provision_selected_folder_catalog(args, logs)
            if should_write_deterministic_route(claim_info, args.role):
                payload, file = write_deterministic_route_outbox(args, claim_info)
                handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                log_info(logs, f"deterministic_route_outbox={handled}")
                for handle in logs:
                    handle.close()
                sys.exit(0)
            clear_stale_outbox(runtime, args.task_id, args.worker_cwd)
            argv = split_launcher(args)
            log_info(logs, f"launcher={json.dumps(argv)}")
            child = subprocess.Popen(argv, cwd=args.worker_cwd, stdin=subprocess.DEVNULL, stdout=logs[0], stderr=logs[1], creationflags=creationflags())
            heartbeat(conn, args, claim_id, session_id, runtime, child.pid)
            started = time.time()
            last_output_progress = started
            last_output_size = output_log_size(logs)
            last_heartbeat = 0
            handled = False
            while True:
                now = time.time()
                output_size = output_log_size(logs)
                if output_size > last_output_size:
                    last_output_size = output_size
                    last_output_progress = now
                    record_output_progress(conn, args, claim_id, output_size)
                if now - last_heartbeat >= HEARTBEAT_SECONDS:
                    heartbeat(conn, args, claim_id, session_id, runtime, child.pid)
                    last_heartbeat = now
                payload, file = read_outbox(runtime, args.task_id, args.worker_cwd)
                if payload:
                    try:
                        handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                    except Exception as error:
                        handled = block_invalid_outbox(conn, args, claim_info, claim_id, session_id, str(error), payload)
                    break
                if read_approved_principal_review(args, claim_info):
                    kill_process_tree(child.pid)
                    payload, file = write_principal_review_transport_outbox(args, claim_info, claim_id, session_id, "approved principal review artifact observed during supervisor polling")
                    handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                    break
                code = child.poll()
                if code is not None:
                    payload, file = read_outbox(runtime, args.task_id, args.worker_cwd)
                    if payload:
                        try:
                            handled = handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file)
                        except Exception as error:
                            handled = block_invalid_outbox(conn, args, claim_info, claim_id, session_id, str(error), payload)
                    else:
                        mark_missing(conn, args, claim_info, claim_id, session_id, f"worker process exited without terminal result exit_code={code}")
                    break
                timeout = ROUTE_ONLY_MISSING_OUTBOX_SECONDS if (claim_info.get("metadata") or {}).get("route_only") is True else MISSING_OUTBOX_SECONDS
                if now - last_output_progress > timeout:
                    kill_process_tree(child.pid)
                    mark_missing(conn, args, claim_info, claim_id, session_id, f"expected worker-outbox missing after {timeout}s without child stdout/stderr progress")
                    break
                time.sleep(OUTBOX_POLL_SECONDS)
            log_info(logs, f"worker_outbox={handled}")
    except Exception as error:
        log_info(logs, f"supervisor_exception={type(error).__name__}: {error}")
        log_info(logs, traceback.format_exc())
        raise
    for handle in logs:
        handle.close()
    sys.exit(0)


if __name__ == "__main__":
    main()
