import json
import logging
import os
import shutil
import socket
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import psycopg
from psycopg.rows import dict_row


logging.basicConfig(level=logging.INFO, format="[backend] %(asctime)s %(levelname)s %(message)s")
ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SELECTED_FOLDER = Path(os.environ.get("CODEFACTORY_SELECTED_FOLDER") or os.getcwd() or ROOT).resolve()
RUNTIME = DEFAULT_SELECTED_FOLDER / ".agent-runtime" / "current"
DASHBOARD = RUNTIME / "dashboard" / "task-matrix.json"
LOG_DIR = RUNTIME / "scheduler" / "logs"
HANDOFF_DIR = RUNTIME / "handoffs"
PROJECT_REGISTRY = RUNTIME / "project-registry.json"
SCHEMA = ROOT / "codefactory-platform" / "backend" / "schema.sql"
CLAIMABLE_STATUSES = {"ready", "retrying"}


ALLOWED_HANDOFFS = {
    "visioner": ["primary-planner"],
    "primary-planner": ["principal-product-owner"],
    "principal-product-owner": ["principal-planner"],
    "principal-planner": ["principal-engineer"],
    "principal-engineer": ["principal-planner", "pir-initiator", "staff-engineer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent"],
    "pir-initiator": ["product-owner", "runtime-maintainer"],
    "product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer", "visioner"],
    "staff-engineer": ["product-owner", "principal-engineer", "developer", "code-reviewer"],
    "developer": ["staff-engineer", "code-reviewer", "tester", "ui-tester"],
    "code-reviewer": ["developer", "staff-engineer"],
    "tester": ["developer", "ui-tester", "product-owner", "test-lead"],
    "ui-tester": ["developer", "product-owner", "test-lead"],
    "e2e-runner": ["developer", "product-owner", "test-lead"],
    "test-lead": ["tester", "ui-tester", "product-owner"],
    "security-reviewer": ["principal-engineer", "staff-engineer", "developer"],
    "database-reviewer": ["principal-engineer", "staff-engineer", "developer"],
    "integration-agent": ["principal-engineer", "staff-engineer", "developer"],
    "release-agent": ["principal-engineer", "runtime-maintainer"],
    "runtime-maintainer": ["primary-planner", "pir-initiator", "product-owner", "interactive-agent"],
    "interactive-agent": ["primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "product-owner", "staff-engineer"],
}

STATE_TRANSITIONS = {
    "planned": ["ready", "cancelled"],
    "ready": ["claimed", "blocked", "cancelled"],
    "claimed": ["running", "blocked", "cancelled"],
    "running": ["handoff", "review", "blocked", "failed"],
    "handoff": ["claimed", "running", "review", "blocked"],
    "review": ["done", "rejected", "blocked"],
    "rejected": ["retrying", "blocked", "cancelled"],
    "failed": ["retrying", "blocked", "cancelled"],
    "retrying": ["ready", "blocked", "cancelled"],
    "blocked": ["ready", "cancelled"],
    "done": [],
    "cancelled": [],
}

RECEIPT_REQUIRED_EVENTS = {"task_result", "review_decision", "approval", "failure"}


def required_token():
    token = os.environ.get("CODEFACTORY_API_TOKEN") or "local-dev"
    return token


def pg_url():
    return os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"


def connect():
    return psycopg.connect(pg_url(), row_factory=dict_row)


def scheduler_wakeup_channel():
    return os.environ.get("CODEFACTORY_SCHEDULER_WAKEUP_CHANNEL") or "codefactory_scheduler_wakeup"


def redis_enabled():
    return str(os.environ.get("CODEFACTORY_REDIS_ENABLED") or "").strip().lower() not in {"0", "false", "no", "off", "disabled"}


def redis_url():
    return os.environ.get("CODEFACTORY_REDIS_URL") or "redis://192.168.4.102:30379"


def parse_redis_url():
    parsed = urlparse(redis_url())
    if parsed.scheme != "redis":
        raise ValueError(f"unsupported Redis URL protocol: {parsed.scheme}")
    return {
        "host": parsed.hostname or "127.0.0.1",
        "port": parsed.port or 6379,
        "password": parsed.password or "",
        "db": int(parsed.path.strip("/") or 0),
    }


def encode_redis_command(parts):
    chunks = [f"*{len(parts)}\r\n".encode("utf-8")]
    for part in parts:
        value = str(part).encode("utf-8")
        chunks.append(f"${len(value)}\r\n".encode("utf-8"))
        chunks.append(value + b"\r\n")
    return b"".join(chunks)


def redis_command(parts, timeout=0.25):
    target = parse_redis_url()
    commands = []
    if target["password"]:
        commands.append(["AUTH", target["password"]])
    if target["db"]:
        commands.append(["SELECT", target["db"]])
    commands.append(parts)
    with socket.create_connection((target["host"], target["port"]), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(b"".join(encode_redis_command(command) for command in commands))
        response = sock.recv(65536).decode("utf-8", errors="replace")
    if response.startswith("-"):
        raise RuntimeError(response.split("\r\n")[0][1:])
    return response


def publish_redis_runtime_event(event_type, payload):
    if not redis_enabled():
        return {"enabled": False, "published": False, "url_configured": bool(redis_url())}
    event = {"event_type": event_type, "ts": time.time(), **(payload or {})}
    fields = []
    for key, value in event.items():
        fields.extend([key, value if isinstance(value, str) else json.dumps(value)])
    stream = os.environ.get("CODEFACTORY_REDIS_STREAM") or "cf:runtime-events"
    channel = os.environ.get("CODEFACTORY_REDIS_CHANNEL") or "cf:scheduler-wakeup"
    try:
        timeout = float(os.environ.get("CODEFACTORY_REDIS_TIMEOUT_SECONDS") or 0.25)
        redis_command(["XADD", stream, "*", *fields], timeout=timeout)
        redis_command(["PUBLISH", channel, json.dumps(event)], timeout=timeout)
        return {"enabled": True, "published": True, "stream": stream, "channel": channel, "url_configured": bool(redis_url()), "reachable": True, "last_error": None}
    except Exception as error:
        return {"enabled": True, "published": False, "stream": stream, "channel": channel, "error": str(error), "url_configured": bool(redis_url()), "reachable": False, "last_error": str(error)}


def notify_scheduler(conn, event_type, task_id=None, role=None):
    redis_result = publish_redis_runtime_event(event_type, {"task_id": task_id, "role": role})
    if redis_result.get("enabled") and not redis_result.get("published") and task_id:
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) select %s, run_id, task_id, 'redis_acceleration_skipped', %s::jsonb from tasks where task_id=%s on conflict do nothing", [f"evt-{uuid.uuid4()}", json.dumps(redis_result), task_id])
    if os.environ.get("CODEFACTORY_SCHEDULER_NOTIFY") == "0":
        return
    payload = json.dumps({"event_type": event_type, "task_id": task_id, "role": role, "ts": time.time()})
    conn.execute("select pg_notify(%s, %s)", [scheduler_wakeup_channel(), payload])


def setup_schema():
    with connect() as conn:
        conn.execute(SCHEMA.read_text(encoding="utf-8"))


def to_json(value):
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except Exception:
        return value


def rows(cursor):
    return [dict(row) for row in cursor.fetchall()]


def safe_name(value):
    text = str(value or "run").strip()
    safe = "".join(char if char.isalnum() or char in {"-", "_", "."} else "-" for char in text)
    return safe.strip(".-") or "run"


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")


def copytree_best_effort(source, target):
    skipped = []
    source = Path(source).resolve()
    target = Path(target).resolve()
    target.mkdir(parents=True, exist_ok=True)
    for root_dir, dir_names, file_names in os.walk(source):
        root_path = Path(root_dir).resolve()
        if root_path == target or target in root_path.parents:
            dir_names[:] = []
            continue
        rel_root = root_path.relative_to(source)
        out_root = target / rel_root
        try:
            out_root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            skipped.append({"path": str(out_root), "error": str(exc)})
            dir_names[:] = []
            continue
        for name in file_names:
            src = root_path / name
            dst = out_root / name
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(str(src), str(dst))
            except OSError as exc:
                skipped.append({"path": str(src), "error": str(exc)})
    return skipped


def rmtree_best_effort(path):
    skipped = []
    root = Path(path).resolve()
    if not root.exists():
        return skipped
    for root_dir, dir_names, file_names in os.walk(root, topdown=False):
        root_path = Path(root_dir)
        for name in file_names:
            target = root_path / name
            try:
                target.unlink(missing_ok=True)
            except OSError as exc:
                skipped.append({"path": str(target), "error": str(exc)})
        for name in dir_names:
            target = root_path / name
            try:
                target.rmdir()
            except OSError as exc:
                skipped.append({"path": str(target), "error": str(exc)})
    try:
        root.rmdir()
    except OSError as exc:
        skipped.append({"path": str(root), "error": str(exc)})
    return skipped


def selected_runtime_root(selected_folder=None):
    folder = Path(selected_folder or DEFAULT_SELECTED_FOLDER).resolve()
    return folder / ".agent-runtime" / "current"


def runtime_path_for(selected_folder, *parts):
    return selected_runtime_root(selected_folder).joinpath(*parts)


def selected_relative(path, selected_folder=None):
    folder = Path(selected_folder or DEFAULT_SELECTED_FOLDER).resolve()
    try:
        return str(Path(path).resolve().relative_to(folder)).replace("\\", "/")
    except Exception:
        return str(path).replace("\\", "/")


def load_project_registry():
    try:
        return json.loads(PROJECT_REGISTRY.read_text(encoding="utf-8"))
    except Exception:
        return {"projects": {}}


def normalize_selected_folder(value):
    if value == ".":
        raise ValueError("selected_folder '.' is not valid for persisted scheduler tasks; pass the selected project folder or omit it to use cwd")
    if not value:
        return str(DEFAULT_SELECTED_FOLDER.resolve())
    selected = str(value)
    registry = load_project_registry()
    projects = registry.get("projects", {}) if isinstance(registry, dict) else {}
    if selected in projects:
        project = projects[selected]
        path_value = project.get("path") if isinstance(project, dict) else project
        resolved = Path(path_value).resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise ValueError(f"registered selected_folder does not exist or is not a directory: {resolved}")
        return str(resolved)
    candidate = Path(selected)
    if candidate.is_absolute():
        resolved = candidate.resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise ValueError(f"selected_folder does not exist or is not a directory: {resolved}")
        return str(resolved)
    raise ValueError("selected_folder must be an absolute path")


def resolve_selected_folder(value):
    if value in {".", ""} or value is None:
        return str(DEFAULT_SELECTED_FOLDER.resolve())
    selected = normalize_selected_folder(value)
    projects = load_project_registry().get("projects", {})
    if selected in projects:
        return str(Path(projects[selected].get("path", selected)).resolve())
    return str(Path(selected).resolve())


def run_iteration(conn, run_id, body):
    requested = body.get("iteration")
    if requested:
        return int(requested)
    visioner_task_id = body.get("visioner_task_id") or body.get("parent_task_id") or f"{run_id}-visioner"
    row = conn.execute("select coalesce(max(iteration), 0) as max_iteration from runs where visioner_task_id=%s", [visioner_task_id]).fetchone()
    if body.get("from_agent") == "visioner" and body.get("to_agent") == "primary-planner":
        return int(row["max_iteration"] or 0) + 1
    current = conn.execute("select iteration from runs where run_id=%s", [run_id]).fetchone()
    return int(current["iteration"] if current else (row["max_iteration"] or 1))


def decorate_runtime_row(item):
    if item and "selected_folder" in item:
        try:
            item["resolved_selected_folder"] = resolve_selected_folder(item.get("selected_folder"))
        except Exception:
            item["resolved_selected_folder"] = item.get("selected_folder")
            item["selected_folder_missing"] = True
    if item and item.get("created_at"):
        try:
            item["age_seconds"] = int(time.time() - item["created_at"].timestamp())
        except Exception:
            pass
    if item and item.get("started_at"):
        try:
            item["running_seconds"] = int(time.time() - item["started_at"].timestamp())
        except Exception:
            pass
    if item and item.get("heartbeat_at"):
        try:
            item["heartbeat_age_seconds"] = int(time.time() - item["heartbeat_at"].timestamp())
        except Exception:
            pass
    return item


def context_window_tokens(metadata=None):
    metadata = to_json(metadata) or {}
    for key in ("context_window_tokens", "context_window", "max_context_tokens"):
        value = metadata.get(key)
        if value:
            return value
    for env_key in ("OPENCODE_CONTEXT_WINDOW", "CODEFACTORY_CONTEXT_WINDOW_TOKENS", "MODEL_CONTEXT_WINDOW_TOKENS"):
        value = os.environ.get(env_key)
        if value:
            return value
    return None


def compact_display_lines(lines, selected_folder=None):
    compacted = []
    previous = None
    repeats = 0
    selected = str(Path(selected_folder).resolve()) if selected_folder else str(DEFAULT_SELECTED_FOLDER)
    for raw in lines:
        line = str(raw).strip()
        if not line or line.startswith("--- worker "):
            continue
        line = line.replace(str(ROOT), ".").replace(selected, ".")
        line = line.replace("\\\\", "/").replace("\\", "/")
        if len(line) > 900:
            line = line[:897] + "..."
        if line == previous:
            repeats += 1
            continue
        if repeats:
            compacted.append(f"[repeat x{repeats + 1}] {previous}")
            repeats = 0
        compacted.append(line)
        previous = line
    if repeats:
        compacted.append(f"[repeat x{repeats + 1}] {previous}")
    return compacted


def deny(message, status=400):
    return status, {"ok": False, "error": message}


def validate_orchestration(event):
    event_type = event.get("event_type")
    if event_type in RECEIPT_REQUIRED_EVENTS and not event.get("orchestration_receipt"):
        return deny("orchestration_receipt is required for runtime event")
    actor = event.get("actor_role") or event.get("reviewer_role") or event.get("approver_role") or event.get("agent_role")
    from_role = event.get("from_role") or event.get("from_agent") or actor
    to_role = event.get("to_role") or event.get("to_agent") or from_role
    override = event.get("override_artifact")
    if from_role and to_role and from_role != to_role and not (override and from_role == "principal-engineer"):
        if to_role not in ALLOWED_HANDOFFS.get(from_role, [from_role]):
            return deny(f"orchestrator denied handoff {from_role} -> {to_role}")
    from_status = event.get("from_status")
    to_status = event.get("to_status")
    if from_status and to_status and not (override and actor == "principal-engineer"):
        if to_status not in STATE_TRANSITIONS.get(from_status, []):
            return deny(f"orchestrator denied transition {from_status} -> {to_status}")
    if event_type == "failure" and event.get("retry_count") is not None and event.get("max_retries") is not None:
        if int(event["retry_count"]) >= int(event["max_retries"]):
            return deny("retry count exceeds or equals max retries")
    if actor == "runtime-maintainer" and event_type in {"review_decision", "approval"}:
        return deny("runtime-maintainer cannot make review, approval, or closure decisions")
    return 200, {"ok": True}


def validate_scheduler_enqueue(body):
    from_agent = body.get("from_agent")
    to_agent = body.get("to_agent") or body.get("role") or body.get("agent_role")
    if from_agent and to_agent and to_agent not in ALLOWED_HANDOFFS.get(from_agent, []):
        return deny(f"scheduler enqueue denied handoff {from_agent} -> {to_agent}")
    if from_agent and to_agent and from_agent != to_agent:
        text = f"{body.get('summary', '')}\n{body.get('required_action', '')}"
        if not any(token in text.lower() for token in ["spawn_required: true", "spawn_required:true"]):
            return deny("scheduler enqueue requires spawn_required: true for non-parent-return handoff")
    if from_agent == "visioner":
        if to_agent != "primary-planner":
            return deny("visioner may enqueue only primary-planner")
        if body.get("workflow_stage") != "intake" or body.get("next_workflow_stage") != "delegated_to_primary_planner":
            return deny("visioner enqueue must use intake -> delegated_to_primary_planner")
        if not body.get("visioner_task_id"):
            return deny("visioner enqueue requires visioner_task_id for idempotent retry")
        if not body.get("orchestration_receipt"):
            return deny("visioner enqueue requires orchestration_receipt")
    if body.get("started") is True or body.get("to_status") == "running":
        return deny("scheduler enqueue cannot mark receiver started/running")
    return 200, {"ok": True}


def spawn_required_from(body):
    if "spawn_required" in body:
        return bool(body.get("spawn_required"))
    text = f"{body.get('summary', '')}\n{body.get('required_action', '')}".lower()
    return "spawn_required: false" not in text


def is_initial_visioner_route(body):
    return (
        body.get("from_agent") == "visioner"
        and body.get("to_agent") == "primary-planner"
        and body.get("workflow_stage") == "intake"
        and body.get("next_workflow_stage") == "delegated_to_primary_planner"
    )


def route_only_from(body, metadata):
    if body.get("route_only") is True or metadata.get("route_only") is True:
        return True
    if "route_only" in body or "route_only" in metadata:
        return False
    return is_initial_visioner_route(body)


def task_category_for(body, metadata, route_only):
    if route_only:
        return "route_only"
    category = metadata.get("task_category") or body.get("task_category")
    if category in {"route_only", "planning_route"}:
        return "standard"
    return category


def declared_artifact_paths(body):
    declared = []
    for field in ("artifact_paths", "artifacts", "expected_artifacts"):
        if field not in body:
            continue
        value = body.get(field)
        if value is None:
            continue
        items = value if isinstance(value, list) else [value]
        for item in items:
            if isinstance(item, str):
                declared.append(item)
            elif isinstance(item, dict):
                path_value = item.get("path") or item.get("artifact_path") or item.get("file")
                if path_value:
                    declared.append(str(path_value))
    return declared


def path_under(path, folder):
    try:
        Path(path).resolve().relative_to(Path(folder).resolve())
        return True
    except Exception:
        return False


def missing_declared_artifacts(body, selected_folder):
    if not (body.get("from_agent") and body.get("to_agent") and body.get("from_agent") != body.get("to_agent") and spawn_required_from(body)):
        return []
    selected = Path(selected_folder).resolve()
    missing = []
    for artifact_path in declared_artifact_paths(body):
        candidate = Path(artifact_path)
        resolved = candidate.resolve() if candidate.is_absolute() else (selected / candidate).resolve()
        if not path_under(resolved, selected) or not resolved.exists():
            missing.append(artifact_path)
    return missing


def tail_text(path, limit=40000):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return ""
    return text[-limit:]


def default_log_tail_limit():
    return int(os.environ.get("CODEFACTORY_LOG_TAIL_BYTES") or 12000)


def log_payload_text(path):
    text = tail_text(path)
    payload = "\n".join(compact_display_lines(text.splitlines(), path.parents[2] if len(path.parents) > 2 else None)).strip()
    return text, payload


def chat_log_text(path):
    _, payload = log_payload_text(path)
    lines = []
    seen = set()
    for raw in payload.splitlines():
        line = raw.strip()
        if not line:
            continue
        ts = ""
        body = line
        try:
            event = json.loads(line)
            timestamp = event.get("timestamp")
            if timestamp:
                ts = time.strftime("%H:%M:%S", time.localtime(int(timestamp) / 1000))
            event_type = event.get("type", "event")
            part = event.get("part") or {}
            if event_type == "tool_use":
                state = part.get("state") or {}
                status = state.get("status", "")
                tool = part.get("tool", "tool")
                if status == "error":
                    body = f"tool {tool} error: {state.get('error', '')}"
                else:
                    input_value = state.get("input") or {}
                    target = input_value.get("filePath") or input_value.get("command") or input_value.get("url") or ""
                    if target:
                        target = str(target).replace(str(ROOT), ".")
                        if len(target) > 140:
                            target = target[:137] + "..."
                    body = f"tool {tool} {status} {target}".strip()
            elif event_type == "text":
                body = (part.get("text") or "").strip() or "assistant text"
                if not body or body == "assistant text":
                    continue
                if len(body) > 500:
                    body = body[:497] + "..."
            elif event_type in {"step_start", "step_finish"}:
                continue
            else:
                body = event_type
        except Exception:
            pass
        if body.startswith("[") and ("resolved_selected_folder" in body or "file_role" in body or "source_of_truth" in body):
            continue
        key = body.lower()
        if key in seen:
            continue
        seen.add(key)
        lines.append(f"[{ts or '--:--:--'}] {body}")
    return "\n".join(lines)


def log_empty_reason(worker, stream, payload):
    if payload:
        return "has output"
    if not worker:
        return "worker row not found"
    metadata = to_json(worker.get("metadata")) or {}
    if worker.get("status") == "spawn_failed":
        return metadata.get("spawn_error") or "spawn failed"
    if worker.get("status") in {"stale", "exited_without_terminal_result"}:
        return "stale heartbeat or child exited without terminal result"
    if worker.get("status") == "blocked":
        return "blocked"
    if stream == "stdout" and worker.get("status") in {"supervisor_spawned", "running"}:
        return "no child output yet; supervisor lifecycle logs are on stderr"
    if worker.get("status") == "supervisor_spawned":
        return "waiting for supervisor claim/spawn lifecycle"
    return "waiting for output"


POSITIVE_WORK_WORDS = ["bright", "steady", "clear", "lucky", "kind", "fresh", "brave", "sunny", "nimble", "golden"]
POSITIVE_WORK_NOUNS = ["spark", "stride", "craft", "flow", "lift", "bloom", "quest", "harbor", "summit", "orbit"]


def positive_work_label(run_id):
    seed = sum((index + 1) * ord(char) for index, char in enumerate(run_id or "run"))
    return f"{POSITIVE_WORK_WORDS[seed % len(POSITIVE_WORK_WORDS)]}-{POSITIVE_WORK_NOUNS[(seed // len(POSITIVE_WORK_WORDS)) % len(POSITIVE_WORK_NOUNS)]}"


def acquire_parent_return_lock(body):
    required = ["run_id", "parent_task_id", "child_task_id", "role", "workflow_stage", "artifact_path"]
    missing = [key for key in required if not body.get(key)]
    if missing:
        raise ValueError(f"missing parent-return lock fields: {', '.join(missing)}")
    lock_id = body.get("lock_id") or f"parent-return-{uuid.uuid4()}"
    lease_seconds = int(body.get("lease_seconds") or 300)
    with connect() as conn:
        row = conn.execute(
            "insert into parent_return_locks(lock_id, run_id, parent_task_id, child_task_id, role, workflow_stage, artifact_path, owner_worker_id, owner_session_id, lease_expires_at) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,now()+(%s::text || ' seconds')::interval) on conflict (parent_task_id, workflow_stage, artifact_path) where status='active' do nothing returning *",
            [lock_id, body["run_id"], body["parent_task_id"], body["child_task_id"], body["role"], body["workflow_stage"], body["artifact_path"], body.get("worker_id"), body.get("session_id"), str(lease_seconds)]
        ).fetchone()
        if row:
            return dict(row), None
        existing = conn.execute("select * from parent_return_locks where parent_task_id=%s and workflow_stage=%s and artifact_path=%s and status='active' order by created_at limit 1", [body["parent_task_id"], body["workflow_stage"], body["artifact_path"]]).fetchone()
        return dict(existing) if existing else None, "parent return merge already locked"


def mirror_dashboard(conn):
    tasks = rows(conn.execute("select task_id, run_id, parent_task_id, role as owner_role, role, status, selected_folder, workflow_stage, next_workflow_stage, session_id, worker_id, attempt as retry_count, max_retries, metadata, created_at, started_at, heartbeat_at, updated_at from tasks order by updated_at desc limit 500"))
    now = time.time()
    for task in tasks:
        metadata = to_json(task.get("metadata")) or {}
        task["metadata"] = metadata
        task["team_id"] = metadata.get("team_id") or task.get("owner_role") or task.get("role") or "unknown"
        task["risk_level"] = metadata.get("risk_level", "medium")
        task["sync_status"] = "synced"
        task["current_loop_step"] = metadata.get("current_loop_step") or loop_step_for(task.get("owner_role"), task.get("workflow_stage"), task.get("status"))
        task["allowed_next_roles"] = ALLOWED_HANDOFFS.get(task.get("owner_role"), [])
        task["immediate_parent_role"] = metadata.get("immediate_parent_role") or "unknown"
        task["retry_owner"] = metadata.get("retry_owner") or task["immediate_parent_role"]
        task["review_owner"] = metadata.get("review_owner") or "staff-engineer"
        task["approval_owner"] = metadata.get("approval_owner") or "product-owner"
        task["escalation_owner"] = metadata.get("escalation_owner") or "principal-engineer"
        task["blocker_context"] = metadata.get("blocked_context")
        task["retry_context"] = metadata.get("retry_context")
        decorate_runtime_row(task)
    team_map = {}
    for task in tasks:
        team = team_map.setdefault(task.get("team_id") or "unknown", {"team_id": task.get("team_id") or "unknown", "active_task_count": 0, "blocked_task_count": 0, "roles": [], "current_stage": task.get("workflow_stage") or "unknown"})
        if task.get("status") in {"ready", "retrying", "running", "claimed", "handoff"}:
            team["active_task_count"] += 1
        if task.get("status") == "blocked":
            team["blocked_task_count"] += 1
        role = task.get("owner_role") or task.get("role")
        if role and role not in team["roles"]:
            team["roles"].append(role)
    scheduler_rows = rows(conn.execute("select * from scheduler_state order by updated_at desc limit 20"))
    workers = rows(conn.execute("select * from worker_processes order by started_at desc limit 200"))
    for worker in workers:
        decorate_runtime_row(worker)
    failures = rows(conn.execute("select failure_class, count(*)::int as count from task_failures group by failure_class"))
    events = rows(conn.execute("select event_type, count(*)::int as count from task_events where created_at > now() - interval '1 hour' group by event_type"))
    body = {
        "project_name": "codefactory-opencode-100x",
        "run_id": tasks[0]["run_id"] if tasks else None,
        "source_of_truth": "postgres",
        "sync_status": "synced",
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "tasks": tasks,
        "compat_version": "dashboard-v2-additive",
        "teams": list(team_map.values()),
        "active_subagents": [worker for worker in workers if worker.get("status") in {"supervisor_spawned", "running"}],
        "daemons": daemons_from_scheduler_state(scheduler_rows),
        "retry_summary": {"by_failure_class": {item["failure_class"]: item["count"] for item in failures}, "total_retries": sum(item["count"] for item in failures)},
        "blocker_summary": {"total_blocked": len([task for task in tasks if task.get("status") == "blocked"])},
        "throughput": {item["event_type"]: item["count"] for item in events},
        "orchestration": {
            "loop": ["visioner", "primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "pir-initiator", "product-owner", "staff-engineer", "developer"],
            "handoff_lifecycle": ["pending", "claimed", "processed", "failed"],
        },
    }
    target = runtime_path_for(tasks[0]["selected_folder"] if tasks else None, "dashboard", "task-matrix.json")
    write_json(target, body)
    return body


def mark_dashboard_sync_pending(conn):
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) select %s, run_id, task_id, 'dashboard_sync_pending', '{}'::jsonb from tasks order by updated_at desc limit 1 on conflict do nothing", [f"evt-{uuid.uuid4()}"])
    target = runtime_path_for(None, "dashboard", "task-matrix.json")
    current = {}
    if target.exists():
        try:
            current = json.loads(target.read_text(encoding="utf-8"))
        except Exception:
            current = {}
    current.update({
        "sync_status": "sync_pending",
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "sync_diagnostics": {
            **(current.get("sync_diagnostics") or {}),
            "stale_reason": "postgres state changed after last mirror write",
            "recovery_action": "call /runtime/state or cf_runtime_get_state to refresh the local mirror",
        },
    })
    write_json(target, current)


def loop_step_for(role, workflow_stage, status):
    if status == "done":
        return "done"
    if role in {"visioner", "primary-planner", "principal-product-owner", "principal-planner", "product-owner"}:
        return "planning" if role != "product-owner" else "product"
    if role in {"principal-engineer", "staff-engineer"}:
        return "architecture"
    if role == "developer":
        return "implementation"
    if role in {"tester", "ui-tester", "test-lead", "e2e-runner"}:
        return "testing"
    if role in {"code-reviewer", "security-reviewer", "database-reviewer", "integration-agent"}:
        return "review"
    if role == "release-agent":
        return "release"
    return "planning"


def daemons_from_scheduler_state(scheduler_rows):
    daemons = {}
    aliases = {
        "agent-orchestrator": "agent_orchestrator",
        "runtime-watchdog": "runtime_watchdog",
        "handoff-router": "handoff_router",
    }
    for row in scheduler_rows:
        name = aliases.get(row.get("scheduler_id"), row.get("scheduler_id") or "unknown")
        heartbeat_age = None
        if row.get("heartbeat_at"):
            heartbeat_age = max(0, int(time.time() - row["heartbeat_at"].timestamp()))
        if row.get("status") != "running":
            health = "down" if row.get("status") in {"stopped", "failed"} else "stale"
        elif heartbeat_age is None:
            health = "unknown"
        else:
            health = "healthy" if heartbeat_age <= 60 else "stale"
        daemons[name] = {
            "status": row.get("status"),
            "health": health,
            "heartbeat_age_seconds": heartbeat_age,
            "heartbeat_at": str(row.get("heartbeat_at")) if row.get("heartbeat_at") else None,
            "updated_at": str(row.get("updated_at")) if row.get("updated_at") else None,
            "global_concurrency": row.get("global_concurrency"),
            "role_concurrency": to_json(row.get("role_concurrency")) or {},
            "metadata": to_json(row.get("metadata")) or {},
        }
    return daemons


def session_artifact_path(task_id, role, selected_folder=None):
    return runtime_path_for(selected_folder, "sessions", task_id, f"{role}.json")


def write_session_artifact(task):
    path = session_artifact_path(task["task_id"], task["role"], task.get("selected_folder"))
    write_json(path, {
        "task_id": task["task_id"],
        "run_id": task.get("run_id"),
        "role": task["role"],
        "selected_folder": task.get("selected_folder"),
        "resolved_selected_folder": resolve_selected_folder(task.get("selected_folder")),
        "status": "running",
        "claim_id": task.get("claim_id"),
        "worker_id": task.get("worker_id"),
        "session_id": task.get("session_id"),
        "attempt": task.get("attempt", 0),
        "started_at": str(task.get("started_at")),
        "db_backed": True,
        "next_handoff": "record result, handoff, blocker, or failure through runtime APIs"
    })
    return selected_relative(path, task.get("selected_folder"))


def write_handoff_mirror(handoff_id, body):
    task_id = body["task_id"]
    selected_folder = body.get("selected_folder")
    path = runtime_path_for(selected_folder, "handoffs", f"{task_id}.json")
    payload = {
        "source_of_truth": "postgres",
        "mirror_only": True,
        "handoff_id": handoff_id,
        "run_id": body.get("run_id"),
        "task_id": task_id,
        "from_agent": body.get("from_agent"),
        "to_agent": body.get("to_agent"),
        "status": "ready",
        "workflow_stage": body.get("workflow_stage"),
        "next_workflow_stage": body.get("next_workflow_stage"),
        "selected_folder": body.get("selected_folder"),
        "resolved_selected_folder": resolve_selected_folder(body.get("selected_folder")),
        "required_action": body.get("required_action", ""),
        "acceptance_criteria": body.get("acceptance_criteria", []),
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    write_json(path, payload)
    return selected_relative(path, selected_folder)


def load_sessions(conn):
    sessions = rows(conn.execute("select task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, claim_id, worker_id, session_id, attempt, created_at, started_at, heartbeat_at, lease_expires_at, updated_at from tasks where session_id is not null order by updated_at desc limit 500"))
    for item in sessions:
        decorate_runtime_row(item)
        item["artifact_path"] = selected_relative(session_artifact_path(item["task_id"], item["role"], item.get("selected_folder")), item.get("selected_folder"))
    return sessions


def load_task_queue(conn):
    tasks = rows(conn.execute("select task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, claim_id, worker_id, session_id, attempt, max_retries, created_at, started_at, heartbeat_at, lease_expires_at, updated_at from tasks order by updated_at desc limit 500"))
    return [decorate_runtime_row(task) for task in tasks]


def append_outbox(event):
    event_id = event.get("event_id") or f"evt-{uuid.uuid4()}"
    body = {**event, "event_id": event_id}
    with connect() as conn:
        conn.execute("insert into runtime_outbox_events(event_id, run_id, task_id, event_type, payload, status, persisted_at) values (%s,%s,%s,%s,%s::jsonb,'queued',now()) on conflict (event_id) do update set payload=excluded.payload, persisted_at=now()", [event_id, body.get("run_id"), body.get("task_id"), body.get("event_type", "runtime_outbox"), json.dumps(body)])
        mark_dashboard_sync_pending(conn)
    return body


def enqueue_task(body):
    if not body.get("run_id"):
        raise ValueError("run_id is required for scheduler enqueue")
    status, validation = validate_scheduler_enqueue(body)
    if status != 200:
        raise ValueError(validation["error"])
    run_id = body["run_id"]
    task_id = body["task_id"]
    role = body.get("role") or body.get("to_agent") or body.get("agent_role")
    parent_task_id = body.get("parent_task_id")
    selected_folder = normalize_selected_folder(body.get("selected_folder"))
    body = {**body, "selected_folder": selected_folder}
    missing_artifacts = missing_declared_artifacts(body, selected_folder)
    if missing_artifacts:
        raise ValueError(f"missing declared artifacts: {json.dumps(missing_artifacts)}")
    with connect() as conn:
        visioner_task_id = body.get("visioner_task_id") or parent_task_id or f"{run_id}-visioner"
        iteration = run_iteration(conn, run_id, {**body, "visioner_task_id": visioner_task_id})
        previous = conn.execute("select run_id from runs where visioner_task_id=%s and iteration < %s order by iteration desc limit 1", [visioner_task_id, iteration]).fetchone()
        metadata_input = body.get("metadata", {}) or {}
        if not isinstance(metadata_input, dict):
            metadata_input = {}
        metadata = {**metadata_input, "source_of_truth": "postgres", "redis_acceleration": {"enabled": redis_enabled(), "url_configured": bool(redis_url()), "authoritative": False}, "action_bias": {"execute_now": True, "enqueue_independent_tasks_immediately": True, "do_not_wait_for_full_plan": True}}
        metadata["route_only"] = route_only_from(body, metadata_input)
        metadata["task_category"] = task_category_for(body, metadata_input, metadata["route_only"])
        metadata.setdefault("work_label", positive_work_label(run_id))
        metadata.setdefault("display_name", f"{run_id} · {metadata['work_label']}")
        conn.execute("insert into runs(run_id, selected_folder, root_task_id, iteration, visioner_task_id, previous_run_id, status, metadata) values (%s,%s,%s,%s,%s,%s,'active',%s::jsonb) on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder, root_task_id=coalesce(runs.root_task_id, excluded.root_task_id), iteration=excluded.iteration, visioner_task_id=excluded.visioner_task_id, previous_run_id=excluded.previous_run_id, metadata=runs.metadata || excluded.metadata", [run_id, selected_folder, body.get("root_task_id") or parent_task_id, iteration, visioner_task_id, previous["run_id"] if previous else body.get("previous_run_id"), json.dumps(metadata)])
        if body.get("from_agent") == "visioner" and body.get("to_agent") == "primary-planner" and not parent_task_id:
            parent_task_id = visioner_task_id
            conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, metadata) values (%s,%s,null,%s,%s,'visioner',%s,'done','intake','delegated_to_primary_planner','Intake captured and delegated to primary-planner','[]'::jsonb,%s::jsonb) on conflict (task_id) do update set status='done', updated_at=now()", [parent_task_id, run_id, visioner_task_id, iteration, selected_folder, json.dumps({"source_of_truth": "postgres", "intake_parent": True})])
        spawn_required = spawn_required_from(body)
        task = conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,%s) on conflict (task_id) do update set status='ready', parent_task_id=excluded.parent_task_id, visioner_task_id=excluded.visioner_task_id, iteration=excluded.iteration, role=excluded.role, selected_folder=excluded.selected_folder, required_action=excluded.required_action, acceptance_criteria=excluded.acceptance_criteria, metadata=excluded.metadata, spawn_required=excluded.spawn_required, updated_at=now() returning *", [task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, body.get("workflow_stage"), body.get("next_workflow_stage"), json.dumps(body.get("read_scope", [])), json.dumps(body.get("edit_scope", [])), json.dumps(body.get("execute_scope", [])), body.get("required_action", ""), json.dumps(body.get("acceptance_criteria", [])), int(body.get("max_retries", 10)), json.dumps(metadata), spawn_required]).fetchone()
        task = decorate_runtime_row(dict(task))
        if body.get("from_agent") and body.get("to_agent"):
            handoff_id = body.get("handoff_id") or f"handoff-{uuid.uuid4()}"
            conn.execute("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'pending',%s,%s,%s::jsonb,%s) on conflict (handoff_id) do update set payload=excluded.payload, lifecycle_status='pending', visioner_task_id=excluded.visioner_task_id, iteration=excluded.iteration, spawn_required=excluded.spawn_required", [handoff_id, run_id, task_id, visioner_task_id, iteration, body["from_agent"], body["to_agent"], body.get("workflow_stage") or "unknown", body.get("next_workflow_stage") or "unknown", json.dumps({**body, "visioner_task_id": visioner_task_id, "iteration": iteration, "spawn_required": spawn_required}), spawn_required])
            mirror_path = write_handoff_mirror(handoff_id, {**body, "run_id": run_id})
            conn.execute("insert into task_artifacts(artifact_id, run_id, task_id, artifact_type, path, summary) values (%s,%s,%s,'handoff_mirror',%s,%s) on conflict (artifact_id) do nothing", [f"artifact-{handoff_id}", run_id, task_id, mirror_path, "PostgreSQL handoff mirror for human inspection"])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_enqueued',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, task_id, json.dumps({"role": role, "status": "ready"})])
        notify_scheduler(conn, "task_enqueued", task_id, role)
        mark_dashboard_sync_pending(conn)
        return task


def claim_task(body):
    claim_id = body.get("claim_id") or f"claim-{uuid.uuid4()}"
    worker_id = body.get("worker_id") or f"worker-{uuid.uuid4()}"
    session_id = body.get("session_id") or f"{body.get('agent_role')}-{int(time.time())}"
    lease = body.get("lease_expires_at")
    with connect() as conn:
        task = conn.execute("update tasks set status='running', claim_id=%s, worker_id=%s, session_id=%s, attempt=attempt+1, lease_expires_at=coalesce(%s::timestamptz, now()+interval '300 seconds'), heartbeat_at=now(), started_at=now(), updated_at=now() where task_id=%s and role=%s and status in ('ready','retrying') returning *", [claim_id, worker_id, session_id, lease, body["task_id"], body.get("agent_role")]).fetchone()
        if not task:
            return None, "task not found, role mismatch, or task is not claimable"
        previous_attempt = conn.execute("select attempt_id from task_attempts where task_id=%s and attempt < %s order by attempt desc limit 1", [task["task_id"], task["attempt"]]).fetchone()
        conn.execute("insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at, previous_attempt_id, visioner_task_id, iteration) values (%s,%s,%s,%s,%s,%s,%s,'running',now(),now(),%s,%s,%s) on conflict (task_id, attempt) do update set heartbeat_at=now()", [f"{task['task_id']}-{task['attempt']}", task["run_id"], task["task_id"], task["attempt"], claim_id, worker_id, session_id, previous_attempt["attempt_id"] if previous_attempt else None, task.get("visioner_task_id"), task.get("iteration") or 1])
        session_path = write_session_artifact(dict(task))
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_claimed_started',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"claim_id": claim_id, "worker_id": worker_id, "session_id": session_id, "attempt": task["attempt"], "session_artifact": session_path})])
        mark_dashboard_sync_pending(conn)
        attempt = conn.execute("select * from task_attempts where task_id=%s and attempt=%s", [task["task_id"], task["attempt"]]).fetchone()
        return {"task": dict(task), "attempt": dict(attempt), "session_artifact": session_path}, None


def heartbeat_task(body):
    with connect() as conn:
        task = conn.execute("update tasks set heartbeat_at=now(), lease_expires_at=coalesce(%s::timestamptz, lease_expires_at), updated_at=now() where task_id=%s and claim_id=%s returning *", [body.get("lease_expires_at"), body["task_id"], body.get("claim_id")]).fetchone()
        if not task:
            return None, "active claim not found"
        conn.execute("update task_attempts set heartbeat_at=now(), last_progress_at=now(), files_touched=%s::jsonb, commands_run=%s::jsonb, bounded_logs=%s, artifacts=%s::jsonb where task_id=%s and claim_id=%s", [json.dumps(body.get("files_touched", [])), json.dumps(body.get("commands_run", [])), body.get("bounded_logs", ""), json.dumps(body.get("artifacts", [])), body["task_id"], body.get("claim_id")])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_heartbeat',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"claim_id": body.get("claim_id")})])
        attempt = conn.execute("select * from task_attempts where task_id=%s and claim_id=%s", [body["task_id"], body.get("claim_id")]).fetchone()
        return {"task": dict(task), "attempt": dict(attempt) if attempt else None}, None


def complete_task(body):
    status_map = {"completed": "done", "blocked": "blocked", "failed": "failed"}
    status = status_map.get(body.get("status"), "failed")
    with connect() as conn:
        task = conn.execute("update tasks set status=%s, updated_at=now() where task_id=%s and claim_id=%s returning *", [status, body["task_id"], body.get("claim_id")]).fetchone()
        if not task:
            return None, "active claim not found"
        conn.execute("update task_attempts set status=%s, finished_at=now(), files_touched=%s::jsonb, commands_run=%s::jsonb, artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [status, json.dumps(body.get("files_changed", [])), json.dumps(body.get("commands_run", [])), json.dumps(body.get("artifacts", [])), body.get("bounded_logs", ""), body["task_id"], body.get("claim_id")])
        conn.execute("update worker_processes set status='stopped', stopped_at=coalesce(stopped_at, now()) where task_id=%s and worker_id=%s and status in ('supervisor_spawned','running')", [body["task_id"], task.get("worker_id")])
        conn.execute("update handoffs set lifecycle_status='processed', completed_at=coalesce(completed_at, now()) where task_id=%s and lifecycle_status='claimed'", [body["task_id"]])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_terminal_result',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"status": status, "summary": body.get("summary", "")})])
        mark_dashboard_sync_pending(conn)
        attempt = conn.execute("select * from task_attempts where task_id=%s and claim_id=%s", [body["task_id"], body.get("claim_id")]).fetchone()
        return {"task": dict(task), "attempt": dict(attempt) if attempt else None}, None


def reap_stale(body):
    with connect() as conn:
        query = "select * from tasks where status in ('claimed','running')"
        params = []
        if body.get("task_id"):
            query += " and task_id=%s"
            params.append(body["task_id"])
        requeued, blocked = [], []
        for task in rows(conn.execute(query, params)):
            failure_id = f"failure-{uuid.uuid4()}"
            failure = {"failure_class": body.get("failure_class", "stuck_subagent"), "summary": body.get("reason") or "lease_expired_or_worker_stale", "recommended_strategy": body.get("recommended_strategy", "restart with prior attempt context")}
            conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,%s,%s,'[]'::jsonb)", [failure_id, task["run_id"], task["task_id"], task["attempt"], failure["failure_class"], failure["summary"], task.get("heartbeat_at"), failure["recommended_strategy"]])
            if int(task.get("attempt") or 0) < int(task.get("max_retries") or os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or 10):
                conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                requeued.append(task["task_id"])
                notify_scheduler(conn, "task_requeued", task["task_id"], task.get("role"))
            else:
                conn.execute("update tasks set status='blocked', metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                blocked.append(task["task_id"])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_stale_recovered',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps(failure)])
        mark_dashboard_sync_pending(conn)
        return {"requeued": requeued, "blocked": blocked}


def scheduler_view():
    with connect() as conn:
        workers = rows(conn.execute("select * from worker_processes order by started_at desc limit 500"))
        for worker in workers:
            decorate_runtime_row(worker)
            metadata = to_json(worker.get("metadata")) or {}
            worker["resolved_selected_folder"] = metadata.get("resolved_selected_folder") or worker.get("resolved_selected_folder")
            worker["stdout_log"] = metadata.get("stdout_log") or f".agent-runtime/current/scheduler/logs/{worker.get('worker_id')}.stdout.log"
            worker["stderr_log"] = metadata.get("stderr_log") or f".agent-runtime/current/scheduler/logs/{worker.get('worker_id')}.stderr.log"
            worker["chat_log"] = metadata.get("chat_log") or f".agent-runtime/current/scheduler/logs/{worker.get('worker_id')}.chat.log"
            worker["context_window_tokens"] = context_window_tokens(metadata)
        scheduler = rows(conn.execute("select * from scheduler_state order by updated_at desc limit 10"))
        run_rows = rows(conn.execute("select * from runs order by created_at desc limit 200"))
        for run in run_rows:
            decorate_runtime_row(run)
            run["elapsed_seconds"] = run.get("running_seconds") or run.get("age_seconds")
            run["context_window_tokens"] = context_window_tokens(run.get("metadata"))
        archives = rows(conn.execute("select * from run_archives order by created_at desc limit 200"))
        return {
            "ok": True,
            "source_of_truth": "postgres",
            "scheduler_state": scheduler[0] if scheduler else {},
            "router_state": rows(conn.execute("select * from scheduler_state where scheduler_id='handoff-router' order by updated_at desc limit 1")),
            "runs": run_rows,
            "active_runs": [run for run in run_rows if run.get("status") == "active"],
            "completed_runs": {
                "success": [run for run in run_rows if run.get("status") == "completed" and run.get("outcome") == "success"],
                "failure": [run for run in run_rows if run.get("status") == "completed" and run.get("outcome") == "failure"],
            },
            "archives": archives,
            "tasks": load_task_queue(conn),
            "handoffs": rows(conn.execute("select * from handoffs order by created_at desc limit 500")),
            "attempts": rows(conn.execute("select * from task_attempts order by started_at desc limit 500")),
            "workers": workers,
            "sessions": load_sessions(conn),
            "events": rows(conn.execute("select * from task_events order by created_at desc limit 200")),
        }


def dashboard_summary():
    with connect() as conn:
        task_counts = {row["status"]: row["count"] for row in rows(conn.execute("select status, count(*)::int as count from tasks group by status"))}
        active_workers = rows(conn.execute("select role, count(*)::int as count from worker_processes where status in ('supervisor_spawned','running') group by role"))
        blocked_tasks = rows(conn.execute("select task_id, run_id, role as owner_role, status, metadata, updated_at from tasks where status='blocked' order by updated_at desc limit 25"))
        for task in blocked_tasks:
            task["metadata"] = to_json(task.get("metadata")) or {}
            task["blocker_context"] = task["metadata"].get("blocked_context")
            decorate_runtime_row(task)
        retry_rows = rows(conn.execute("select failure_class, count(*)::int as count from task_failures group by failure_class"))
        scheduler_rows = rows(conn.execute("select * from scheduler_state order by updated_at desc limit 20"))
        return {
            "ok": True,
            "source_of_truth": "postgres",
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "task_counts_by_status": task_counts,
            "active_runs": rows(conn.execute("select run_id, selected_folder, status, created_at, metadata from runs where status='active' order by created_at desc limit 25")),
            "completed_runs": rows(conn.execute("select run_id, selected_folder, outcome, completed_at from runs where status='completed' order by completed_at desc limit 25")),
            "active_workers": active_workers,
            "blocked_tasks": blocked_tasks,
            "retry_summary": {"by_failure_class": {row["failure_class"]: row["count"] for row in retry_rows}, "total_retries": sum(row["count"] for row in retry_rows)},
            "daemon_health": daemons_from_scheduler_state(scheduler_rows),
        }


DASHBOARD_HTML = r'''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CodeFactory Command Deck</title><style>:root{--bg:#070912;--panel:#101525cc;--text:#eef4ff;--muted:#8ea0c7;--cyan:#38f8ff;--pink:#ff3df2;--lime:#a8ff3e;--red:#ff4d6d;--blue:#6d7cff}*{box-sizing:border-box}body{margin:0;color:var(--text);font-family:Inter,Segoe UI,Arial,sans-serif;background:radial-gradient(circle at 12% 8%,#18295c 0,#070912 34%),radial-gradient(circle at 88% 18%,#43135f 0,#070912 32%),linear-gradient(135deg,#070912,#0c1022);min-height:100vh;overflow:hidden}body:before{content:"";position:fixed;inset:0;background:linear-gradient(#ffffff05 1px,transparent 1px),linear-gradient(90deg,#ffffff05 1px,transparent 1px);background-size:36px 36px;pointer-events:none}header{height:76px;display:flex;align-items:center;justify-content:space-between;padding:0 24px;border-bottom:1px solid #ffffff18;background:#070912a8;backdrop-filter:blur(16px)}.brand{display:flex;gap:14px;align-items:center}.mark{width:42px;height:42px;border-radius:14px;background:conic-gradient(from 160deg,var(--cyan),var(--pink),var(--lime),var(--cyan));box-shadow:0 0 28px #38f8ff55}.brand h1{font-size:19px;margin:0}.brand p{margin:3px 0 0;color:var(--muted);font-size:12px}.status{display:flex;gap:10px;color:var(--muted);font-size:12px}.dot{width:9px;height:9px;border-radius:50%;background:var(--lime);box-shadow:0 0 16px var(--lime)}main{height:calc(100vh - 76px);display:grid;grid-template-columns:340px 1fr 440px;gap:16px;padding:16px}.panel{min-height:0;background:var(--panel);border:1px solid #ffffff18;border-radius:22px;box-shadow:0 18px 60px #0008,inset 0 1px #ffffff12;backdrop-filter:blur(18px);overflow:hidden}.panelHead{padding:16px;border-bottom:1px solid #ffffff14;display:flex;align-items:center;justify-content:space-between}.panelHead h2{font-size:14px;margin:0;text-transform:uppercase;letter-spacing:1.4px}.panelBody{height:calc(100% - 57px);overflow:auto;padding:12px}.stack{display:grid;gap:10px}select,button{background:#0a1021;color:var(--text);border:1px solid #ffffff1f;border-radius:12px;padding:9px 11px}button{cursor:pointer;background:linear-gradient(135deg,#1a2450,#2b1951);box-shadow:0 0 18px #6d7cff33}.runCard,.workerCard{padding:12px;border:1px solid #ffffff14;border-radius:16px;background:linear-gradient(135deg,#121a32cc,#0d1225cc);cursor:pointer;position:relative;overflow:hidden}.runCard:before,.workerCard:before{content:"";position:absolute;inset:0 0 auto 0;height:2px;background:linear-gradient(90deg,var(--cyan),var(--pink),var(--lime));opacity:.65}.runCard.active{border-color:var(--cyan);box-shadow:0 0 24px #38f8ff2d}.title{font-weight:700;font-size:13px;word-break:break-word}.meta{color:var(--muted);font-size:11px;margin-top:6px;line-height:1.45}.pill{display:inline-flex;border:1px solid #ffffff1d;border-radius:999px;padding:3px 8px;font-size:11px;margin:3px 4px 0 0;background:#ffffff08}.hero{display:grid;grid-template-rows:auto 1fr}.toolbar{display:flex;gap:10px;align-items:center}.graph{height:100%;padding:22px;overflow:auto}.lane{display:flex;align-items:center;gap:28px;min-width:max-content;padding:28px 10px}.node{width:180px;min-height:110px;border-radius:20px;background:linear-gradient(145deg,#16203c,#0c1226);border:1px solid #ffffff1d;box-shadow:0 12px 40px #0007,0 0 28px #38f8ff12;position:relative;padding:14px;cursor:pointer}.node:after{content:"";position:absolute;right:-32px;top:50%;width:32px;height:2px;background:linear-gradient(90deg,var(--cyan),transparent)}.node:last-child:after{display:none}.nodeRole{font-weight:800;font-size:13px;text-transform:uppercase;letter-spacing:.8px}.nodeTask{font-size:11px;color:var(--muted);margin-top:8px;word-break:break-word}.nodeStatus{position:absolute;right:12px;top:12px;width:10px;height:10px;border-radius:50%;background:var(--muted);box-shadow:0 0 16px currentColor}.node.running .nodeStatus{background:var(--lime);color:var(--lime)}.node.ready .nodeStatus{background:var(--cyan);color:var(--cyan)}.node.blocked .nodeStatus,.node.failed .nodeStatus{background:var(--red);color:var(--red)}.node.done .nodeStatus{background:var(--blue);color:var(--blue)}.detailsGrid{display:grid;grid-template-rows:auto auto 1fr;height:100%;min-height:0}.logBox{margin:0;padding:14px;background:#050814;border-top:1px solid #ffffff12;white-space:pre-wrap;word-break:break-word;overflow:auto;font-family:Consolas,monospace;font-size:12px;color:#dbe7ff}.sectionTitle{font-size:11px;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted);margin:12px 0 8px}.empty{color:var(--muted);padding:18px;text-align:center;border:1px dashed #ffffff22;border-radius:14px}.small{font-size:11px;color:var(--muted)}@media(max-width:1100px){body{overflow:auto}main{height:auto;grid-template-columns:1fr}.panel{min-height:360px}}</style></head><body><header><div class="brand"><div class="mark"></div><div><h1>CodeFactory Command Deck</h1><p>Runs, agent graph flow, linked iterations, and live stdio logs</p></div></div><div class="status"><span class="dot"></span><span id="systemStatus">loading</span></div></header><main><section class="panel"><div class="panelHead"><h2>Runs</h2><button onclick="load()">Refresh</button></div><div class="panelBody"><div id="runs" class="stack"></div></div></section><section class="panel hero"><div class="panelHead"><h2>Agent Flow</h2><div class="toolbar"><select id="iterationSelect"></select><span id="runMeta" class="small"></span></div></div><div id="graph" class="graph"></div></section><section class="panel detailsGrid"><div class="panelHead"><h2>Agent Logs</h2><div class="toolbar"><select id="stream"><option value="stdout">stdout</option><option value="stderr">stderr</option></select></div></div><div class="panelBody"><div id="selection" class="small">Select a run, node, or worker.</div><div class="sectionTitle">Running Workers</div><div id="workers" class="stack"></div></div><pre id="log" class="logBox"></pre></section></main><script>let state={runs:[],tasks:[],handoffs:[],attempts:[],workers:[],events:[]},selectedRun=null,selectedIteration=null,selectedWorker=null;async function api(p){const r=await fetch(p);return await r.json()}function cls(s){return String(s||'').replace(/[^a-z0-9_-]/gi,'').toLowerCase()}function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}function byRun(id){return state.tasks.filter(t=>t.run_id===id)}function iterations(id){const v=[...new Set(byRun(id).map(t=>t.iteration||1))].sort((a,b)=>a-b);return v.length?v:[1]}function renderRuns(){runs.innerHTML='';if(!state.runs.length){runs.innerHTML='<div class="empty">No runs yet</div>';return}state.runs.forEach(r=>{const tasks=byRun(r.run_id),active=tasks.filter(t=>['running','ready','retrying'].includes(t.status)).length,el=document.createElement('div');el.className='runCard '+(r.run_id===selectedRun?'active':'');el.innerHTML=`<div class="title">${esc(r.run_id)}</div><div class="meta">iteration ${r.iteration||1} · ${tasks.length} tasks · ${active} active<br>${esc(r.selected_folder||'')}</div><span class="pill">visioner ${esc(r.visioner_task_id||'n/a')}</span>`;el.onclick=()=>selectRun(r.run_id);runs.appendChild(el)})}function selectRun(id){selectedRun=id;const its=iterations(id);selectedIteration=selectedIteration&&its.includes(Number(selectedIteration))?Number(selectedIteration):its[its.length-1];renderAll()}function renderIterationSelect(){iterationSelect.innerHTML='';if(!selectedRun)return;iterations(selectedRun).forEach(it=>{const o=document.createElement('option');o.value=it;o.textContent='Iteration '+it;o.selected=Number(selectedIteration)===Number(it);iterationSelect.appendChild(o)});iterationSelect.onchange=()=>{selectedIteration=Number(iterationSelect.value);renderAll()}}function graphTasks(){return selectedRun?state.tasks.filter(t=>t.run_id===selectedRun&&Number(t.iteration||1)===Number(selectedIteration||1)).sort((a,b)=>new Date(a.created_at)-new Date(b.created_at)):[]}function renderGraph(){const tasks=graphTasks(),run=state.runs.find(r=>r.run_id===selectedRun);runMeta.textContent=run?run.selected_folder||'':'';if(!selectedRun){graph.innerHTML='<div class="empty">Select a run to view the agent graph.</div>';return}if(!tasks.length){graph.innerHTML='<div class="empty">No tasks in this iteration.</div>';return}graph.innerHTML=`<div class="lane">${tasks.map(t=>`<div class="node ${cls(t.status)}" data-task="${esc(t.task_id)}"><span class="nodeStatus"></span><div class="nodeRole">${esc(t.role)}</div><div class="nodeTask">${esc(t.task_id)}</div><div class="meta">${esc(t.workflow_stage||'')} -> ${esc(t.next_workflow_stage||'')}<br>attempt ${esc(t.attempt||0)} · ${esc(t.status)}</div></div>`).join('')}</div>`;graph.querySelectorAll('.node').forEach(n=>n.onclick=()=>showTask(n.dataset.task))}function renderWorkers(){workers.innerHTML='';const visible=state.workers.filter(w=>!selectedRun||w.run_id===selectedRun);if(!visible.length){workers.innerHTML='<div class="empty">No workers</div>';return}visible.forEach(w=>{const el=document.createElement('div');el.className='workerCard';el.innerHTML=`<div class="title">${esc(w.role)} · ${esc(w.status)}</div><div class="meta">${esc(w.worker_id)}<br>pid ${esc(w.pid||'')} · heartbeat ${esc(w.heartbeat_age_seconds??'')}s<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}</div>`;el.onclick=()=>showWorker(w.worker_id);workers.appendChild(el)})}function showTask(id){const t=state.tasks.find(x=>x.task_id===id),atts=state.attempts.filter(a=>a.task_id===id).sort((a,b)=>a.attempt-b.attempt),hs=state.handoffs.filter(h=>h.task_id===id);selection.innerHTML=`<div class="title">${esc(t.role)} · ${esc(t.task_id)}</div><div class="meta">status ${esc(t.status)} · run ${esc(t.run_id)} · iteration ${esc(t.iteration||1)}<br>parent ${esc(t.parent_task_id||'none')} · visioner ${esc(t.visioner_task_id||'none')}<br>${esc(t.selected_folder||'')}</div><div class="sectionTitle">Linked attempts</div>${atts.map(a=>`<span class="pill">#${esc(a.attempt)} ${esc(a.status)} prev ${esc(a.previous_attempt_id||'none')}</span>`).join('')||'<span class="small">none</span>'}<div class="sectionTitle">Handoffs</div>${hs.map(h=>`<span class="pill">${esc(h.from_agent)} -> ${esc(h.to_agent)} ${esc(h.lifecycle_status)}</span>`).join('')||'<span class="small">none</span>'}`;const w=state.workers.find(w=>w.task_id===id);if(w)showWorker(w.worker_id,false)}async function showWorker(id,update=true){selectedWorker=id;const w=state.workers.find(x=>x.worker_id===id);if(update&&w)selection.innerHTML=`<div class="title">${esc(w.role)} · ${esc(w.worker_id)}</div><div class="meta">${esc(w.status)} · pid ${esc(w.pid||'')} · task ${esc(w.task_id||'')}<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}</div>`;await loadLog()}async function loadLog(){if(!selectedWorker){log.textContent='';return}const d=await api(`/api/logs?worker_id=${encodeURIComponent(selectedWorker)}&stream=${encodeURIComponent(stream.value)}`);log.textContent=d.log||'';log.scrollTop=log.scrollHeight}function renderAll(){renderRuns();renderIterationSelect();renderGraph();renderWorkers();systemStatus.textContent=`${state.runs.length} runs · ${state.tasks.filter(t=>t.status==='running').length} running agents`}async function load(){state=await api('/api/scheduler');if(!selectedRun&&state.runs?.length)selectedRun=state.runs[0].run_id;if(selectedRun&&!state.runs.find(r=>r.run_id===selectedRun))selectedRun=state.runs[0]?.run_id||null;renderAll();if(selectedWorker)loadLog()}stream.onchange=loadLog;load();setInterval(load,4000);</script></body></html>'''


def dashboard_html():
    html = DASHBOARD_HTML
    html = html.replace("body{margin:0;color:var(--text);font-family:Inter,Segoe UI,Arial,sans-serif;", "body{margin:0;color:var(--text);font-family:Inter,Segoe UI,Arial,sans-serif;overflow-y:auto;")
    html = html.replace("main{height:calc(100vh - 76px);display:grid;grid-template-columns:340px 1fr 440px;gap:16px;padding:16px}", "main{min-height:calc(100vh - 76px);display:grid;grid-template-columns:300px minmax(420px,520px) minmax(420px,1fr);grid-template-areas:'runs flow details';gap:16px;padding:16px}@media(max-width:1180px){main{grid-template-columns:1fr;grid-template-areas:'runs' 'flow' 'details'}}")
    html = html.replace(".panelBody{height:calc(100% - 55px);overflow:auto;padding:14px}", ".panelBody{height:calc(100% - 55px);overflow:auto;padding:14px}.runsPanel{grid-area:runs}.flowPanel{grid-area:flow;height:calc(100vh - 108px);min-height:0}.flowPanel .panelBody{height:calc(100% - 55px);max-height:calc(100vh - 163px);overflow-y:auto;overflow-x:hidden}.detailsPanel{grid-area:details}.detailsGrid .panelBody{height:auto;min-height:0;overflow:visible;padding-bottom:0}@media(max-width:1180px){.flowPanel{height:auto;max-height:none}.flowPanel .panelBody{max-height:70vh}}")
    html = html.replace(".detailsGrid{display:grid;grid-template-rows:auto auto 1fr;height:100%;min-height:0}.logBox{margin:0;padding:14px;background:#050814;border-top:1px solid #ffffff12;white-space:pre-wrap;word-break:break-word;overflow:auto;font-family:Consolas,monospace;font-size:12px;color:#dbe7ff}", ".detailsGrid{display:block;height:calc(100vh - 108px);min-height:620px;overflow:visible}.logBox{margin:12px 0 0;padding:18px 20px;min-height:calc(100vh - 250px);border:1px solid #ffffff14;border-radius:20px;background:#050814;white-space:pre-wrap;word-break:break-word;overflow:visible;font-family:Consolas,monospace;font-size:13px;line-height:1.65;color:#dbe7ff}.flowPanel .panelBody{overflow-y:auto;overflow-x:hidden}.flowPanel .lane{display:flex;flex-direction:column;align-items:stretch;gap:10px;width:100%;min-width:0}.flowPanel .node{width:100%;min-width:0;min-height:unset;padding:12px}.flowPanel .nodeTask{overflow-wrap:anywhere}.logBox.empty{display:flex;align-items:center;justify-content:center;color:#8ea0c7;font-family:Inter,Segoe UI,Arial,sans-serif;font-style:italic}.logToolbar{display:flex;gap:8px;align-items:center}.logHint{color:#8ea0c7;font-size:11px}")
    html = html.replace('<section class="panel">', '<section class="panel runsPanel">', 1)
    html = html.replace('<section class="panel">', '<section class="panel flowPanel">', 1)
    html = html.replace('<section class="panel detailsGrid">', '<section class="panel detailsGrid detailsPanel">')
    html = html.replace("<select id=\"stream\"><option value=\"stdout\">stdout</option><option value=\"stderr\">stderr</option></select>", "<div class=\"logToolbar\"><select id=\"stream\"><option value=\"stdout\">stdout</option><option value=\"stderr\">stderr</option></select><span id=\"logHint\" class=\"logHint\">select a worker</span></div>")
    html = html.replace("function esc(v){return String(v??'').replace", "function meta(o){if(!o)return {};if(typeof o==='object')return o;try{return JSON.parse(o)}catch{return {}}}function esc(v){return String(v??'').replace")
    html = html.replace("function meta(o){if(!o)return {};if(typeof o==='object')return o;try{return JSON.parse(o)}catch{return {}}}function esc", "function meta(o){if(!o)return {};if(typeof o==='object')return o;try{return JSON.parse(o)}catch{return {}}}function dur(s){s=Number(s||0);if(!s)return 'n/a';const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60;return h?`${h}h ${m}m`:m?`${m}m ${sec}s`:`${sec}s`}function esc")
    html = html.replace("let state={runs:[],tasks:[],handoffs:[],attempts:[],workers:[],events:[]},selectedRun=null,selectedIteration=null,selectedWorker=null;", "let state={runs:[],tasks:[],handoffs:[],attempts:[],workers:[],events:[]},selectedRun=null,selectedIteration=null,selectedWorker=null,selectedTask=null,selectedAttempt=null;")
    html = html.replace("async function api(p){const r=await fetch(p);return await r.json()}", "async function api(p){const r=await fetch(p);return await r.json()}async function postJson(p,b){let token=localStorage.getItem('codefactoryToken')||'local-dev',r=await fetch(p,{method:'POST',headers:{'content-type':'application/json','authorization':`Bearer ${token}`},body:JSON.stringify(b||{})});if(r.status===401){const next=prompt('CodeFactory API token','');if(next){localStorage.setItem('codefactoryToken',next);r=await fetch(p,{method:'POST',headers:{'content-type':'application/json','authorization':`Bearer ${next}`},body:JSON.stringify(b||{})})}}const d=await r.json().catch(()=>({ok:false,error:r.statusText}));if(!r.ok||d.ok===false)throw new Error(d.detail||d.error||r.statusText);return d}")
    html = html.replace("function renderRuns(){runs.innerHTML='';const all=state.runs||[];if(!all.length){runs.innerHTML='<div class=\"empty\">No runs yet</div>';return}function card(r){const rt=byRun(r.run_id),active=rt.filter(t=>['running','ready','retrying'].includes(t.status)).length,el=document.createElement('div');el.className='runCard '+(r.run_id===selectedRun?'active':'');const m=meta(r.metadata);el.innerHTML=`<div class=\"title\">${esc(m.display_name||r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${rt.length} tasks · ${active} active · ${esc(r.status||'')} ${esc(r.outcome||'')}</div><span class=\"chip\">timer ${dur(r.elapsed_seconds||r.age_seconds)}</span> <span class=\"chip\">context ${esc(r.context_window_tokens||'n/a')}</span>`;el.onclick=()=>selectRun(r.run_id);return el}", "function renderRuns(){runs.innerHTML='';const all=state.runs||[];if(!all.length){runs.innerHTML='<div class=\"empty\">No runs yet</div>';return}function card(r){const rt=byRun(r.run_id),active=rt.filter(t=>['running','ready','retrying'].includes(t.status)).length,el=document.createElement('div');el.className='runCard '+(r.run_id===selectedRun?'active':'');const m=meta(r.metadata);el.innerHTML=`<div class=\"title\">${esc(m.display_name||r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${rt.length} tasks · ${active} active · ${esc(r.status||'')} ${esc(r.outcome||'')}</div><span class=\"chip\">timer ${dur(r.elapsed_seconds||r.age_seconds)}</span> <span class=\"chip\">context ${esc(r.context_window_tokens||'n/a')}</span> <button class=\"dangerBtn\" data-delete-run=\"${esc(r.run_id)}\">Delete Run</button>`;el.onclick=()=>selectRun(r.run_id);el.querySelector('[data-delete-run]').onclick=e=>{e.stopPropagation();deleteRun(r.run_id)};return el}")
    html = html.replace("const runs=state.runs||[],tasks=state.tasks||[],workers=state.workers||[];", "const runs=state.runs||[],tasks=state.tasks||[],workers=state.workers||[],activeRuns=state.active_runs||runs.filter(r=>r.status==='active'),completed=state.completed_runs||{success:[],failure:[]};")
    html = html.replace("el.innerHTML=`<div class=\"title\">${esc(r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${tasks.length} tasks · ${active} active<br>${esc(r.selected_folder||'')}</div><span class=\"pill\">visioner ${esc(r.visioner_task_id||'n/a')}</span>`;", "const m=meta(r.metadata);el.innerHTML=`<div class=\"title\">${esc(m.display_name||r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${tasks.length} tasks · ${active} active<br>${esc(r.selected_folder||'')}</div><span class=\"pill\">${esc(m.work_label||'positive work')}</span> <span class=\"pill\">visioner ${esc(r.visioner_task_id||'n/a')}</span>`;")
    html = html.replace(".panelHead h2{font-size:14px;margin:0;text-transform:uppercase;letter-spacing:1.4px}", ".panelHead h2{font-size:14px;margin:0;text-transform:uppercase;letter-spacing:1.4px}.runGroup{margin-bottom:12px}.runGroup summary{cursor:pointer;color:var(--cyan);font-size:12px;text-transform:uppercase;letter-spacing:1px;margin:8px 0}")
    html = html.replace("function renderRuns(){runs.innerHTML='';if(!state.runs.length){runs.innerHTML='<div class=\"empty\">No runs yet</div>';return}state.runs.forEach(r=>{const tasks=byRun(r.run_id),active=tasks.filter(t=>['running','ready','retrying'].includes(t.status)).length,el=document.createElement('div');el.className='runCard '+(r.run_id===selectedRun?'active':'');const m=meta(r.metadata);el.innerHTML=`<div class=\"title\">${esc(m.display_name||r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${tasks.length} tasks · ${active} active<br>${esc(r.selected_folder||'')}</div><span class=\"pill\">${esc(m.work_label||'positive work')}</span> <span class=\"pill\">visioner ${esc(r.visioner_task_id||'n/a')}</span>`;el.onclick=()=>selectRun(r.run_id);runs.appendChild(el)})}", "function renderRuns(){runs.innerHTML='';const all=state.runs||[];if(!all.length){runs.innerHTML='<div class=\"empty\">No runs yet</div>';return}function card(r){const rt=byRun(r.run_id),active=rt.filter(t=>['running','ready','retrying'].includes(t.status)).length,el=document.createElement('div');el.className='runCard '+(r.run_id===selectedRun?'active':'');const m=meta(r.metadata);el.innerHTML=`<div class=\"title\">${esc(m.display_name||r.run_id)}</div><div class=\"meta\">iteration ${r.iteration||1} · ${rt.length} tasks · ${active} active · ${esc(r.status||'')} ${esc(r.outcome||'')}<br>${esc(r.selected_folder||'')}</div><span class=\"pill\">${esc(m.work_label||'positive work')}</span> <span class=\"pill\">visioner ${esc(r.visioner_task_id||'n/a')}</span>`;el.onclick=()=>selectRun(r.run_id);return el}function group(title,list,open,parent=runs){const d=document.createElement('details');d.className='runGroup';d.open=open;d.innerHTML=`<summary>${esc(title)} (${list.length})</summary>`;const box=document.createElement('div');box.className='stack';list.forEach(r=>box.appendChild(card(r)));if(!list.length)box.innerHTML='<div class=\"empty\">No runs</div>';d.appendChild(box);parent.appendChild(d)}group('Active Run',state.active_runs||all.filter(r=>r.status==='active'),true);const completed=state.completed_runs||{};const completedWrap=document.createElement('details');completedWrap.className='runGroup';completedWrap.innerHTML=`<summary>Completed Run (${(completed.success||[]).length+(completed.failure||[]).length})</summary>`;const completedBox=document.createElement('div');completedBox.className='stack';completedWrap.appendChild(completedBox);group('Success',completed.success||[],false,completedBox);group('Failure',completed.failure||[],false,completedBox);runs.appendChild(completedWrap)}")
    html = html.replace("attempt ${esc(t.attempt||0)} · ${esc(t.status)}</div></div>`", "attempt ${esc(t.attempt||0)} · ${esc(t.status)} · running ${dur(t.running_seconds)} · age ${dur(t.age_seconds)}</div></div>`")
    html = html.replace("<br>parent ${esc(t.parent_task_id||'none')} · visioner ${esc(t.visioner_task_id||'none')}<br>${esc(t.selected_folder||'')}</div>", "<br>parent ${esc(t.parent_task_id||'none')} · visioner ${esc(t.visioner_task_id||'none')}<br>running ${dur(t.running_seconds)} · age ${dur(t.age_seconds)} · heartbeat ${dur(t.heartbeat_age_seconds)}<br>${esc(t.selected_folder||'')}</div>")
    html = html.replace("worker ${esc(w.status)} · pid ${esc(w.pid||'')} · heartbeat ${esc(w.heartbeat_age_seconds??'')}s<br>", "worker ${esc(w.status)} · pid ${esc(w.pid||'')} · running ${dur(w.running_seconds)} · heartbeat ${dur(w.heartbeat_age_seconds)}<br>")
    html = html.replace("</div><pre id=\"log\" class=\"logBox\"></pre></section>", "<div class=\"sectionTitle\">Live Output</div><div id=\"log\" class=\"logBox chatLog empty\">Select a worker to view stdout/stderr.</div></div></section>")
    html = html.replace("graph.innerHTML=`<div class=\"lane\">${tasks.map(t=>`<div class=\"node ${cls(t.status)}\" data-task=\"${esc(t.task_id)}\"><span class=\"nodeStatus\"></span><div class=\"nodeRole\">${esc(t.role)}</div><div class=\"nodeTask\">${esc(t.task_id)}</div><div class=\"meta\">${esc(t.workflow_stage||'')} -> ${esc(t.next_workflow_stage||'')}<br>attempt ${esc(t.attempt||0)} · ${esc(t.status)}</div></div>`).join('')}</div>`;", "const ordered=[...tasks].sort((a,b)=>((a.parent_task_id?1:0)-(b.parent_task_id?1:0))||String(a.created_at||'').localeCompare(String(b.created_at||'')));graph.innerHTML=`<div class=\"lane\">${ordered.map(t=>{const w=state.workers.find(x=>x.task_id===t.task_id);return `<div class=\"node ${cls(t.status)} ${selectedWorker&&w?.worker_id===selectedWorker?'selected':''}\" data-task=\"${esc(t.task_id)}\"><span class=\"nodeStatus\"></span><div class=\"nodeRole\">${esc(t.role)}</div><div class=\"nodeTask\">${esc(t.task_id)}</div><div class=\"meta\">${esc(t.workflow_stage||'')} -> ${esc(t.next_workflow_stage||'')}<br>attempt ${esc(t.attempt||0)} · ${esc(t.status)}</div></div>`}).join('')}</div>`;")
    html = html.replace(".node.done .nodeStatus{background:var(--blue);color:var(--blue)}", ".node.done .nodeStatus{background:var(--blue);color:var(--blue)}.node.selected{outline:2px solid var(--pink);box-shadow:0 0 0 1px #ff3df266,0 18px 42px #ff3df222}")
    html = html.replace("function renderWorkers(){workers.innerHTML='';const visible=state.workers.filter(w=>!selectedRun||w.run_id===selectedRun);if(!visible.length){workers.innerHTML='<div class=\"empty\">No workers</div>';return}visible.forEach(w=>{const el=document.createElement('div');el.className='workerCard';el.innerHTML=`<div class=\"title\">${esc(w.role)} · ${esc(w.status)}</div><div class=\"meta\">${esc(w.worker_id)}<br>pid ${esc(w.pid||'')} · heartbeat ${esc(w.heartbeat_age_seconds??'')}s<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}</div>`;el.onclick=()=>showWorker(w.worker_id);workers.appendChild(el)})}", "function renderWorkers(){workers.innerHTML='';workers.style.display='none'}")
    html = html.replace("<div class=\"sectionTitle\">Running Workers</div><div id=\"workers\" class=\"stack\"></div>", "<div id=\"workers\" class=\"stack\"></div>")
    html = html.replace("async function showWorker(id,update=true){selectedWorker=id;const w=state.workers.find(x=>x.worker_id===id);if(update&&w)selection.innerHTML=`<div class=\"title\">${esc(w.role)} · ${esc(w.worker_id)}</div><div class=\"meta\">${esc(w.status)} · pid ${esc(w.pid||'')} · task ${esc(w.task_id||'')}<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}</div>`;await loadLog()}", "async function showWorker(id,update=true){selectedWorker=id;const w=state.workers.find(x=>x.worker_id===id),t=state.tasks.find(x=>x.task_id===w?.task_id);if(update&&w)selection.innerHTML=`<div class=\"title\">${esc(w.role)} · ${esc(t?.task_id||w.task_id||'')}</div><div class=\"meta\">worker ${esc(w.status)} · pid ${esc(w.pid||'')} · heartbeat ${esc(w.heartbeat_age_seconds??'')}s<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}</div>`;renderGraph();await loadLog()}")
    html = html.replace("async function loadLog(){if(!selectedWorker){log.textContent='';return}const d=await api(`/api/logs?worker_id=${encodeURIComponent(selectedWorker)}&stream=${encodeURIComponent(stream.value)}`);log.textContent=d.log||'';log.scrollTop=log.scrollHeight}", "async function loadLog(){const hint=document.getElementById('logHint');if(!selectedWorker){renderChatLog('Select a worker to view stdout/stderr.',true);if(hint)hint.textContent='select a worker';return}const d=await api(`/api/logs?worker_id=${encodeURIComponent(selectedWorker)}&stream=${encodeURIComponent(stream.value)}`);const text=(d.log||'').trim();renderChatLog(text||d.empty_reason||'waiting for output',!text);if(hint)hint.textContent=d.empty?d.empty_reason:`${stream.value} · ${text.split('\\n').length} lines · newest below`}")
    html = html.replace(".flowPanel .lane{display:flex;flex-direction:column;align-items:stretch;gap:10px;width:100%;min-width:0}", ".flowPanel .lane{display:flex!important;flex-direction:column!important;flex-wrap:nowrap!important;align-items:stretch!important;justify-content:flex-start;gap:12px;width:100%;min-width:0;max-width:100%;overflow-x:hidden}.flowPanel .lane>*{flex:0 0 auto;width:100%!important;max-width:100%!important}")
    html = html.replace(".flowPanel .node{width:100%;min-width:0;min-height:unset;padding:12px}", ".flowPanel .node{position:relative;width:100%!important;min-width:0;min-height:unset;padding:13px 14px 14px}.flowPanel .node:not(:last-child)::after{content:\"\";position:absolute;left:24px;bottom:-12px;width:2px;height:12px;background:linear-gradient(var(--cyan),transparent);opacity:.55}.nodeMetrics{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}.chip{display:inline-flex;align-items:center;gap:4px;border:1px solid #ffffff18;border-radius:999px;padding:3px 7px;background:#ffffff09;color:#cbd8ff;font-size:11px}")
    html = html.replace("<div class=\"meta\">${esc(t.workflow_stage||'')} -> ${esc(t.next_workflow_stage||'')}<br>attempt ${esc(t.attempt||0)} · ${esc(t.status)}</div>", "<div class=\"nodeMetrics\"><span class=\"chip\">timer ${dur(t.running_seconds||t.age_seconds)}</span><span class=\"chip\">age ${dur(t.age_seconds)}</span><span class=\"chip\">${esc(t.status)}</span></div>")
    html = html.replace("<br>${esc(r.selected_folder||'')}</div><span class=\"pill\">${esc(m.work_label||'positive work')}</span> <span class=\"pill\">visioner ${esc(r.visioner_task_id||'n/a')}</span>", "</div><span class=\"chip\">timer ${dur(r.elapsed_seconds||r.age_seconds)}</span> <span class=\"chip\">context ${esc(r.context_window_tokens||'n/a')}</span>")
    html = html.replace("worker ${esc(w.status)} · pid ${esc(w.pid||'')} · heartbeat ${esc(w.heartbeat_age_seconds??'')}s<br>${esc(w.resolved_selected_folder||w.selected_folder||'')}", "worker ${esc(w.status)} · pid ${esc(w.pid||'')} · running ${dur(w.running_seconds)} · heartbeat ${dur(w.heartbeat_age_seconds)}<br>context ${esc(w.context_window_tokens||'n/a')} · task ${esc(w.task_id||'')}")
    html = html.replace("const text=(d.chat_log||d.payload_log||'').trim();", "const text=(d.log||'').trim();")
    html = html.replace("const text=(d.display_log||d.chat_log||d.payload_log||'').trim();", "const text=(d.log||'').trim();")
    html = html.replace("`${stream.value} · ${text.split('\\n').length} lines · newest below`", "`${stream.value} · ${text.split('\\n').length} lines · runtime ${dur(d.running_seconds)} · context ${esc(d.context_window_tokens||'n/a')}`")
    html = html.replace("<span class=\"chip\">context ${esc(r.context_window_tokens||'n/a')}</span>`;el.onclick=()=>selectRun(r.run_id);return el}function group", "<span class=\"chip\">context ${esc(r.context_window_tokens||'n/a')}</span> <button class=\"dangerBtn\" data-delete-run=\"${esc(r.run_id)}\">Delete Run</button>`;el.onclick=()=>selectRun(r.run_id);const b=el.querySelector('[data-delete-run]');if(b)b.onclick=e=>{e.stopPropagation();deleteRun(r.run_id)};return el}function group")
    html = html.replace("function showTask(id){const t=state.tasks.find(x=>x.task_id===id),atts=state.attempts.filter(a=>a.task_id===id).sort((a,b)=>a.attempt-b.attempt),hs=state.handoffs.filter(h=>h.task_id===id);selection.innerHTML=`<div class=\"title\">${esc(t.role)} · ${esc(t.task_id)}</div><div class=\"meta\">status ${esc(t.status)} · run ${esc(t.run_id)} · iteration ${esc(t.iteration||1)}<br>parent ${esc(t.parent_task_id||'none')} · visioner ${esc(t.visioner_task_id||'none')}<br>running ${dur(t.running_seconds)} · age ${dur(t.age_seconds)} · heartbeat ${dur(t.heartbeat_age_seconds)}<br>${esc(t.selected_folder||'')}</div><div class=\"sectionTitle\">Linked attempts</div>${atts.map(a=>`<span class=\"pill\">#${esc(a.attempt)} ${esc(a.status)} prev ${esc(a.previous_attempt_id||'none')}</span>`).join('')||'<span class=\"small\">none</span>'}<div class=\"sectionTitle\">Handoffs</div>${hs.map(h=>`<span class=\"pill\">${esc(h.from_agent)} -> ${esc(h.to_agent)} ${esc(h.lifecycle_status)}</span>`).join('')||'<span class=\"small\">none</span>'}`;const w=state.workers.find(w=>w.task_id===id);if(w)showWorker(w.worker_id,false)}", "function showTask(id){const t=state.tasks.find(x=>x.task_id===id);if(!t)return;selectedTask=id;selectedAttempt=null;selectedWorker=null;const atts=state.attempts.filter(a=>a.task_id===id).sort((a,b)=>a.attempt-b.attempt),hs=state.handoffs.filter(h=>h.task_id===id),blocked=t.status==='blocked'?`<button class=\"actionBtn\" onclick=\"restartBlockedTask('${esc(t.task_id)}')\">Restart Blocked</button>`:'';selection.innerHTML=`<div class=\"title\">${esc(t.role)} · ${esc(t.task_id)}</div><div class=\"meta\">status ${esc(t.status)} · run ${esc(t.run_id)} · iteration ${esc(t.iteration||1)}<br>parent ${esc(t.parent_task_id||'none')} · visioner ${esc(t.visioner_task_id||'none')}<br>running ${dur(t.running_seconds)} · age ${dur(t.age_seconds)} · heartbeat ${dur(t.heartbeat_age_seconds)}<br>${esc(t.selected_folder||'')}</div>${blocked}<div class=\"sectionTitle\">Linked attempts</div>${atts.map(a=>`<span class=\"pill clickable\" data-attempt=\"${esc(a.attempt)}\">#${esc(a.attempt)} ${esc(a.status)} prev ${esc(a.previous_attempt_id||'none')}</span>`).join('')||'<span class=\"small\">none</span>'}<div class=\"sectionTitle\">Handoffs</div>${hs.map(h=>`<span class=\"pill\">${esc(h.from_agent)} -> ${esc(h.to_agent)} ${esc(h.lifecycle_status)}</span>`).join('')||'<span class=\"small\">none</span>'}`;selection.querySelectorAll('[data-attempt]').forEach(a=>a.onclick=()=>showTaskLog(id,a.dataset.attempt));renderGraph();showTaskLog(id)}")
    html = html.replace("async function showWorker(id,update=true){selectedWorker=id;const w=state.workers.find(x=>x.worker_id===id),t=state.tasks.find(x=>x.task_id===w?.task_id);if(update&&w)selection.innerHTML=", "async function showWorker(id,update=true){selectedTask=null;selectedAttempt=null;selectedWorker=id;const w=state.workers.find(x=>x.worker_id===id),t=state.tasks.find(x=>x.task_id===w?.task_id);if(update&&w)selection.innerHTML=")
    html = html.replace("async function loadLog(){const hint=document.getElementById('logHint');", "function renderChatLog(text,empty=false){log.classList.toggle('empty',empty);if(empty){log.textContent=text;return}const lines=String(text||'').split('\\n');log.innerHTML=lines.map(line=>`<div class=\"logMsg ${stream.value}\"><span class=\"logSource\">${esc(stream.value)}</span><span class=\"logText\">${esc(line||' ')}</span></div>`).join('');log.scrollTop=log.scrollHeight}async function loadLog(){if(selectedTask)return showTaskLog(selectedTask,selectedAttempt);const hint=document.getElementById('logHint');")
    html = html.replace("function renderAll(){renderRuns();renderIterationSelect();renderGraph();renderWorkers();systemStatus.textContent=`${state.runs.length} runs · ${state.tasks.filter(t=>t.status==='running').length} running agents`}", "async function restartBlockedTask(taskId){if(!confirm(`Restart blocked task ${taskId}?`))return;try{const d=await postJson('/tasks/restart-blocked',{task_id:taskId});alert(`Restarted ${d.result?.count??0} blocked task(s).`);await load();showTask(taskId)}catch(e){alert(`Restart failed: ${e.message}`)}}async function restoreRunFiles(runId,selectedFolder,backupPath){return postJson('/runtime/restore-run-files',{run_id:runId,selected_folder:selectedFolder,backup_path:backupPath})}async function deleteRun(runId){const r=(state.runs||[]).find(x=>x.run_id===runId);if(!confirm(`Delete run ${runId}? This removes it from PostgreSQL and copies current runtime files to a backup first.`))return;try{const d=await postJson('/runtime/delete-run',{run_id:runId,selected_folder:r?.selected_folder});const backup=d.result?.backup?.backup_path;if(confirm(`Run ${runId} deleted. Restore copied runtime files from backup now?`)){await restoreRunFiles(runId,r?.selected_folder,backup);alert('Runtime files restored.')}await load()}catch(e){alert(`Delete failed: ${e.message}`)}}async function showTaskLog(taskId,attempt=null){selectedTask=taskId;selectedAttempt=attempt;selectedWorker=null;const hint=document.getElementById('logHint'),q=`task_id=${encodeURIComponent(taskId)}&stream=${encodeURIComponent(stream.value)}${attempt!=null?`&attempt=${encodeURIComponent(attempt)}`:''}`;const d=await api(`/api/task-logs?${q}`),text=(d.log||'').trim();log.textContent=text||d.empty_reason||'waiting for task log';log.classList.toggle('empty',!text);if(hint)hint.textContent=`task ${taskId}${d.attempt!=null?` attempt ${d.attempt}`:''} · ${stream.value} · ${text?text.split('\\n').length:0} lines${d.from_bounded_logs?' · bounded logs':''}`;renderGraph()}function renderAll(){renderRuns();renderIterationSelect();renderGraph();renderWorkers();systemStatus.textContent=`${state.runs.length} runs · ${state.tasks.filter(t=>t.status==='running').length} running agents`}")
    html = html.replace("</style></head>", ".flowPanel .graph{overflow-y:auto!important;overflow-x:hidden!important}.flowPanel .lane,.graph>.lane{display:flex!important;flex-direction:column!important;flex-wrap:nowrap!important;align-items:stretch!important;gap:12px!important;min-width:0!important;width:100%!important;padding:12px!important}.flowPanel .node,.graph>.lane>.node{width:100%!important;max-width:100%!important;min-height:unset!important}.flowPanel .node:after,.graph>.lane>.node:after{right:auto!important;top:auto!important;left:24px!important;bottom:-12px!important;width:2px!important;height:12px!important;background:linear-gradient(var(--cyan),transparent)!important}.flowPanel .node:last-child:after,.graph>.lane>.node:last-child:after{display:none!important}</style></head>")
    html = html.replace("</style></head>", ".actionBtn,.dangerBtn{border:1px solid #ffffff22;border-radius:999px;padding:5px 9px;background:#ffffff10;color:var(--text);cursor:pointer;font-size:11px}.dangerBtn{border-color:#ff4d6d66;color:#ffd7df;margin-left:6px}.clickable{cursor:pointer}.chatLog{display:flex;flex-direction:column;gap:8px;white-space:normal}.logMsg{display:grid;grid-template-columns:64px 1fr;gap:10px;align-items:start;padding:9px 11px;border:1px solid #ffffff12;border-radius:14px;background:#ffffff08}.logMsg.stderr{border-color:#ff4d6d44;background:#3b0b161f}.logSource{font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:var(--muted);padding-top:2px}.logText{white-space:pre-wrap;word-break:break-word;font-family:Consolas,monospace;font-size:12px;line-height:1.45;color:#dbe7ff}</style></head>")
    html = html.replace("graph.querySelectorAll('.node').forEach(n=>n.onclick=()=>showTask(n.dataset.task))", "const lane=graph.querySelector('.lane');if(lane){lane.style.display='flex';lane.style.flexDirection='column';lane.style.flexWrap='nowrap';lane.style.alignItems='stretch';lane.style.width='100%';lane.style.minWidth='0';lane.querySelectorAll('.node').forEach(n=>{n.style.width='100%';n.style.maxWidth='100%';n.style.flex='0 0 auto'})}graph.querySelectorAll('.node').forEach(n=>n.onclick=()=>showTask(n.dataset.task))")
    return html


def reset_runtime_mirror():
    for child in RUNTIME.glob("scheduler/prompts/*.md"):
        child.unlink(missing_ok=True)
    for child in RUNTIME.glob("scheduler/logs/worker-*.stdout.log"):
        child.unlink(missing_ok=True)
    for child in RUNTIME.glob("scheduler/logs/worker-*.stderr.log"):
        child.unlink(missing_ok=True)
    for child in RUNTIME.glob("scheduler/logs/worker-*.chat.log"):
        child.unlink(missing_ok=True)
    for child in RUNTIME.glob("handoffs/*.json"):
        child.unlink(missing_ok=True)
    for child in RUNTIME.glob("sessions/*/*.json"):
        child.unlink(missing_ok=True)
    return {"ok": True, "cleared": ["scheduler/prompts/*.md", "scheduler/logs/worker-*.stdout.log", "scheduler/logs/worker-*.stderr.log", "handoffs/*.json", "sessions/*/*.json"], "source_of_truth": "postgres_preserved"}


def archive_agent_folders(selected_folder, run_id, outcome):
    selected = Path(resolve_selected_folder(selected_folder)).resolve()
    archive_root = selected / ".agent-archive" / outcome / safe_name(run_id) / time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    archived = []
    for child in selected.iterdir():
        if not child.is_dir() or not child.name.startswith(".agent-") or child.name == ".agent-archive":
            continue
        target = archive_root / child.name
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            target = archive_root / f"{child.name}-{uuid.uuid4().hex[:8]}"
        shutil.move(str(child), str(target))
        archived.append({"from": child.name, "to": selected_relative(target, selected)})
    return archived


def archive_run(body):
    run_id = body.get("run_id")
    outcome = body.get("outcome")
    if not run_id:
        raise ValueError("run_id is required")
    if outcome not in {"success", "failure"}:
        raise ValueError("outcome must be success or failure")
    with connect() as conn:
        run = conn.execute("select * from runs where run_id=%s", [run_id]).fetchone()
        if not run:
            raise ValueError(f"run not found: {run_id}")
        selected_folder = body.get("selected_folder") or run["selected_folder"]
        archived = archive_agent_folders(selected_folder, run_id, outcome)
        archive_id = body.get("archive_id") or f"archive-{uuid.uuid4()}"
        summary = body.get("summary") or f"Run archived as {outcome}"
        metadata = {"source_of_truth": "postgres", "archive_agent_folders": True, **(body.get("metadata") or {})}
        conn.execute("update runs set status='completed', outcome=%s, completed_at=coalesce(completed_at, now()), archived_at=now(), metadata=metadata || %s::jsonb where run_id=%s", [outcome, json.dumps({"archive_id": archive_id, "archive_outcome": outcome}), run_id])
        conn.execute("insert into run_archives(archive_id, run_id, outcome, selected_folder, archived_paths, summary, metadata) values (%s,%s,%s,%s,%s::jsonb,%s,%s::jsonb) on conflict (archive_id) do update set archived_paths=excluded.archived_paths, summary=excluded.summary, metadata=excluded.metadata", [archive_id, run_id, outcome, str(Path(selected_folder).resolve()), json.dumps(archived), summary, json.dumps(metadata)])
        conn.execute("insert into runtime_outbox_events(event_id, run_id, event_type, payload, status, persisted_at) values (%s,%s,'run_archive',%s::jsonb,'queued',now())", [f"evt-{uuid.uuid4()}", run_id, json.dumps({"run_id": run_id, "outcome": outcome, "archived_paths": archived, "summary": summary})])
        mark_dashboard_sync_pending(conn)
        archive = conn.execute("select * from run_archives where archive_id=%s", [archive_id]).fetchone()
        updated = conn.execute("select * from runs where run_id=%s", [run_id]).fetchone()
        return {"run": dict(updated), "archive": dict(archive), "archived_paths": archived}


def backup_current_runtime(selected_folder, run_id, reason):
    selected = Path(resolve_selected_folder(selected_folder)).resolve()
    current = selected / ".agent-runtime" / "current"
    backup_dir = selected / ".agent-archive" / "runtime-backups" / "deleted-runs" / safe_name(run_id) / time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    backup_current = backup_dir / "current"
    backup_dir.mkdir(parents=True, exist_ok=True)
    metadata = {"run_id": run_id, "reason": reason, "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "source": selected_relative(current, selected)}
    if current.exists():
        metadata["skipped"] = copytree_best_effort(current, backup_current)
        metadata["current_existed"] = True
    else:
        metadata["current_existed"] = False
    write_json(backup_dir / "metadata.json", metadata)
    return {"backup_path": selected_relative(backup_current, selected), "metadata_path": selected_relative(backup_dir / "metadata.json", selected), "current_existed": metadata["current_existed"]}


def delete_run(body):
    run_id = body.get("run_id")
    if not run_id:
        raise ValueError("run_id is required")
    with connect() as conn:
        run = conn.execute("select * from runs where run_id=%s", [run_id]).fetchone()
        if not run:
            raise ValueError(f"run not found: {run_id}")
        selected_folder = body.get("selected_folder") or run["selected_folder"]
        active_other = conn.execute("select run_id from runs where run_id<>%s and selected_folder=%s and status='active' limit 1", [run_id, run["selected_folder"]]).fetchone()
        if active_other and not body.get("force"):
            raise ValueError(f"selected folder has active run {active_other['run_id']}; pass force=true to delete shared runtime files")
        backup = backup_current_runtime(selected_folder, run_id, "delete-run")
        current = selected_runtime_root(resolve_selected_folder(selected_folder))
        for table in [
            "task_events",
            "task_artifacts",
            "task_failures",
            "task_locks",
            "parent_return_locks",
            "task_attempts",
            "handoffs",
            "worker_processes",
            "tasks",
            "run_archives",
        ]:
            conn.execute(f"delete from {table} where run_id=%s", [run_id])
        conn.execute("delete from orchestration_events where run_id=%s", [run_id])
        conn.execute("delete from evidence_receipts where run_id=%s", [run_id])
        conn.execute("delete from edit_locks where run_id=%s", [run_id])
        conn.execute("delete from task_claims where run_id=%s", [run_id])
        conn.execute("delete from runtime_outbox_events where run_id=%s", [run_id])
        deleted = conn.execute("delete from runs where run_id=%s returning run_id", [run_id]).fetchone()
        mark_dashboard_sync_pending(conn)
        delete_skipped = rmtree_best_effort(current)
        return {"deleted_run_id": deleted["run_id"] if deleted else run_id, "backup": backup, "deleted_runtime_path": selected_relative(current, resolve_selected_folder(selected_folder)), "delete_skipped": delete_skipped, "source_of_truth": "postgres"}


def cleanup_selected_folder(body):
    run_id = body.get("run_id")
    selected_folder = body.get("selected_folder")
    if not run_id:
        raise ValueError("run_id is required")
    if body.get("preserve_postgres") is not True:
        raise ValueError("preserve_postgres=true is required")
    with connect() as conn:
        run = conn.execute("select * from runs where run_id=%s", [run_id]).fetchone()
        if not run:
            raise ValueError(f"run not found: {run_id}")
        selected_folder = selected_folder or run["selected_folder"]
        selected = Path(resolve_selected_folder(selected_folder)).resolve()
        run_selected = Path(resolve_selected_folder(run["selected_folder"])).resolve()
        if selected != run_selected:
            raise ValueError("selected_folder does not match run selected_folder")
        active = conn.execute("select task_id from tasks where run_id=%s and status in ('ready','retrying','claimed','running','handoff','review') limit 1", [run_id]).fetchone()
        if active and not body.get("force"):
            raise ValueError(f"run has active task {active['task_id']}; pass force=true to clean local files")
        backup = backup_current_runtime(str(selected), run_id, "cleanup-selected-folder")
        current = selected / ".agent-runtime" / "current"
        dag_current = selected / ".agent-dag" / "current"
        deleted = []
        delete_skipped = []
        for target in [current, dag_current]:
            if target.exists():
                delete_skipped.extend(rmtree_best_effort(target))
                deleted.append(selected_relative(target, selected))
        conn.execute("update runs set status='completed', outcome=coalesce(outcome,'failure'), completed_at=coalesce(completed_at, now()), metadata=metadata || %s::jsonb where run_id=%s", [json.dumps({"cleanup_selected_folder": True, "backup": backup, "preserve_postgres": True, "delete_skipped": delete_skipped}), run_id])
        conn.execute("insert into task_events(event_id, run_id, event_type, payload) values (%s,%s,'selected_folder_cleanup',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, json.dumps({"deleted": deleted, "backup": backup, "preserve_postgres": True, "delete_skipped": delete_skipped})])
        mark_dashboard_sync_pending(conn)
        return {"run_id": run_id, "deleted": deleted, "backup": backup, "delete_skipped": delete_skipped, "source_of_truth": "postgres_preserved"}


def restore_run_files(body):
    selected_folder = body.get("selected_folder") or DEFAULT_SELECTED_FOLDER
    selected = Path(resolve_selected_folder(selected_folder)).resolve()
    backup_path = body.get("backup_path")
    run_id = body.get("run_id")
    if backup_path:
        backup = Path(backup_path)
        if backup.is_absolute():
            raise ValueError("backup_path must be project-relative")
        source = (selected / backup).resolve()
    elif run_id:
        roots = sorted((selected / ".agent-archive" / "runtime-backups" / "deleted-runs" / safe_name(run_id)).glob("*/current"))
        if not roots:
            raise ValueError(f"backup not found for run_id: {run_id}")
        source = roots[-1].resolve()
    else:
        raise ValueError("backup_path or run_id is required")
    backup_root = (selected / ".agent-archive" / "runtime-backups").resolve()
    if not source.exists() or backup_root not in source.parents:
        raise ValueError("backup_path must exist under .agent-runtime/backups")
    current = selected / ".agent-runtime" / "current"
    displaced = None
    if current.exists():
        displaced_dir = selected / ".agent-archive" / "runtime-backups" / "restore-overwritten" / safe_name(run_id or "manual") / time.strftime("%Y%m%d-%H%M%S", time.gmtime()) / "current"
        copytree_best_effort(current, displaced_dir)
        displaced = selected_relative(displaced_dir, selected)
        shutil.rmtree(str(current))
    copytree_best_effort(source, current)
    return {"restored_from": selected_relative(source, selected), "restored_to": selected_relative(current, selected), "displaced_backup": displaced}


def restart_blocked_tasks(body):
    task_id = body.get("task_id")
    run_id = body.get("run_id")
    if not task_id and not run_id:
        raise ValueError("task_id or run_id is required")
    params = []
    where = ["status='blocked'"]
    if task_id:
        where.append("task_id=%s")
        params.append(task_id)
    if run_id:
        where.append("run_id=%s")
        params.append(run_id)
    retry_context = {"reason": body.get("reason") or "manual restart-blocked", "restarted_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    with connect() as conn:
        tasks = rows(conn.execute(f"update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{{}}'::jsonb), '{{retry_context}}', %s::jsonb), updated_at=now() where {' and '.join(where)} returning *", [json.dumps(retry_context), *params]))
        for task in tasks:
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_restart_blocked',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps(retry_context)])
            notify_scheduler(conn, "task_requeued", task["task_id"], task.get("role"))
        mark_dashboard_sync_pending(conn)
        return {"restarted": tasks, "count": len(tasks)}


def task_logs(query):
    task_id = query.get("task_id", [""])[0]
    if not task_id:
        raise ValueError("task_id is required")
    attempt = query.get("attempt", [None])[0]
    stream = query.get("stream", ["stdout"])[0]
    if stream not in {"stdout", "stderr"}:
        raise ValueError("stream must be stdout or stderr")
    with connect() as conn:
        if attempt is not None:
            row = conn.execute("select a.*, t.selected_folder from task_attempts a join tasks t on t.task_id=a.task_id where a.task_id=%s and a.attempt=%s order by a.started_at desc limit 1", [task_id, int(attempt)]).fetchone()
        else:
            row = conn.execute("select a.*, t.selected_folder from task_attempts a join tasks t on t.task_id=a.task_id where a.task_id=%s order by a.attempt desc, a.started_at desc limit 1", [task_id]).fetchone()
    if not row:
        return {"ok": True, "task_id": task_id, "attempt": attempt, "log": "", "path": None, "empty": True, "empty_reason": "task attempt not found"}
    selected_folder = row.get("selected_folder")
    path = runtime_path_for(selected_folder, "scheduler", "logs", f"{row.get('worker_id')}.{stream}.log") if row.get("worker_id") else None
    log = tail_text(path) if path else ""
    fallback = row.get("bounded_logs") or ""
    display = log or fallback
    return {"ok": True, "task_id": task_id, "attempt": row.get("attempt"), "stream": stream, "path": selected_relative(path, selected_folder) if path else None, "log": display, "from_bounded_logs": not bool(log) and bool(fallback), "empty": not bool(display)}


def legacy_dashboard_html():
    return """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CodeFactory Agent Orchestrator</title><style>body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#0f172a;color:#e2e8f0}header{padding:16px 20px;background:#111827;border-bottom:1px solid #334155}main{display:grid;grid-template-columns:420px 1fr;gap:16px;padding:16px}.card{background:#111827;border:1px solid #334155;border-radius:10px;padding:12px}.row{padding:10px;border-bottom:1px solid #1f2937;cursor:pointer}.row:hover{background:#1e293b}.muted{color:#94a3b8;font-size:12px}.pill{display:inline-block;border-radius:999px;padding:2px 8px;background:#334155;font-size:12px}pre{white-space:pre-wrap;word-break:break-word;background:#020617;border-radius:8px;padding:12px;min-height:320px;max-height:70vh;overflow:auto}button{background:#2563eb;color:white;border:0;border-radius:6px;padding:7px 10px}select{background:#020617;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px}@media(max-width:900px){main{grid-template-columns:1fr}}</style></head><body><header><strong>CodeFactory Agent Orchestrator</strong> <span id="status" class="muted"></span></header><main><section class="card"><button onclick="load()">Refresh</button><h3>Tasks / Handoffs / Sessions</h3><div id="tasks"></div><h3>Agents / Workers</h3><div id="workers"></div></section><section class="card"><div><select id="stream"><option value="stdout">stdout</option><option value="stderr">stderr</option></select> <span id="selected" class="muted">No worker selected</span></div><pre id="details"></pre></section></main><script>let selectedWorker=null;async function api(path){const res=await fetch(path);return await res.json()}function row(title,meta,onClick){const el=document.createElement('div');el.className='row';el.innerHTML=`<div>${title}</div><div class="muted">${meta}</div>`;el.onclick=onClick;return el}function taskMeta(t){return `run=${t.run_id} folder=${t.selected_folder} resolved=${t.resolved_selected_folder||''} age=${t.age_seconds??''}s running=${t.running_seconds??''}s hb=${t.heartbeat_age_seconds??''}s`}async function showLogs(worker){selectedWorker=worker;document.getElementById('selected').textContent=worker.worker_id;const stream=document.getElementById('stream').value;const data=await api(`/api/logs?worker_id=${encodeURIComponent(worker.worker_id)}&stream=${stream}`);document.getElementById('details').textContent=data.log||''}function showJson(value){selectedWorker=null;document.getElementById('selected').textContent='details';document.getElementById('details').textContent=JSON.stringify(value,null,2)}async function load(){const data=await api('/api/sessions');document.getElementById('status').textContent=new Date().toLocaleTimeString();const tasks=document.getElementById('tasks');tasks.innerHTML='';(data.tasks||[]).forEach(t=>tasks.appendChild(row(`${t.role} <span class="pill">${t.status}</span>`,`${t.task_id} ${taskMeta(t)}`,()=>showJson(t))));(data.handoffs||[]).forEach(h=>tasks.appendChild(row(`${h.from_agent}->${h.to_agent} <span class="pill">${h.lifecycle_status}</span>`,`${h.task_id} run=${h.run_id}`,()=>showJson(h))));const workers=document.getElementById('workers');workers.innerHTML='';(data.workers||[]).forEach(w=>workers.appendChild(row(`${w.role} <span class="pill">${w.status}</span>`,`${w.task_id} pid=${w.pid||''} folder=${w.selected_folder} resolved=${w.resolved_selected_folder||''}`,()=>showLogs(w))))}document.getElementById('stream').onchange=()=>selectedWorker&&showLogs(selectedWorker);load();setInterval(load,5000)</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = json.dumps(body, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self):
        expected = f"Bearer {required_token()}"
        return self.headers.get("authorization") == expected

    def _body(self):
        length = int(self.headers.get("content-length", "0"))
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path in {"/", "/sessions"}:
            html = dashboard_html().encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return
        if parsed.path == "/runtime/state":
            if not self._authorized():
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            with connect() as conn:
                self._send(200, {"ok": True, "dashboard": mirror_dashboard(conn), "query": parse_qs(parsed.query)})
            return
        if parsed.path == "/tasks/ready":
            if not self._authorized():
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            role = parse_qs(parsed.query).get("role", [None])[0]
            with connect() as conn:
                if role:
                    tasks = rows(conn.execute("select * from tasks where status in ('ready','retrying') and role=%s order by created_at", [role]))
                else:
                    tasks = rows(conn.execute("select * from tasks where status in ('ready','retrying') order by created_at"))
            self._send(200, {"ok": True, "tasks": tasks})
            return
        if parsed.path in {"/scheduler/state", "/api/scheduler"}:
            self._send(200, scheduler_view())
            return
        if parsed.path == "/api/dashboard/summary":
            self._send(200, dashboard_summary())
            return
        if parsed.path == "/api/sessions":
            with connect() as conn:
                self._send(200, {"ok": True, "tasks": load_task_queue(conn), "handoffs": rows(conn.execute("select * from handoffs order by created_at desc limit 500")), "sessions": load_sessions(conn), "workers": scheduler_view().get("workers", [])})
            return
        if parsed.path == "/api/logs":
            query = parse_qs(parsed.query)
            worker_id = query.get("worker_id", [""])[0]
            stream = query.get("stream", ["stdout"])[0]
            if stream not in {"stdout", "stderr"} or not worker_id:
                self._send(400, {"ok": False, "error": "worker_id and stream=stdout|stderr are required"})
                return
            with connect() as conn:
                worker_rows = rows(conn.execute("select * from worker_processes where worker_id=%s limit 1", [worker_id]))
            selected_folder = worker_rows[0].get("selected_folder") if worker_rows else None
            path = runtime_path_for(selected_folder, "scheduler", "logs", f"{worker_id}.{stream}.log")
            raw = query.get("raw", ["0"])[0] == "1"
            log, payload = log_payload_text(path)
            reason = log_empty_reason(worker_rows[0] if worker_rows else None, stream, payload)
            worker = decorate_runtime_row(worker_rows[0]) if worker_rows else {}
            metadata = to_json(worker.get("metadata")) or {}
            display_log = log
            display_tail = display_log[-default_log_tail_limit():]
            body = {"ok": True, "worker_id": worker_id, "stream": stream, "path": selected_relative(path, selected_folder), "empty": not bool(display_log), "empty_reason": reason, "display_log": display_tail, "payload_log": payload, "log": display_tail, "line_count": len(display_log.splitlines()), "truncated": len(display_log) > default_log_tail_limit(), "running_seconds": worker.get("running_seconds"), "age_seconds": worker.get("age_seconds"), "heartbeat_age_seconds": worker.get("heartbeat_age_seconds"), "context_window_tokens": context_window_tokens(metadata)}
            if raw:
                body.update({"log": log, "payload_log": payload})
            self._send(200, body)
            return
        if parsed.path == "/api/task-logs":
            try:
                self._send(200, task_logs(parse_qs(parsed.query)))
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/api/runtime/reset-mirror":
            self._send(200, reset_runtime_mirror())
            return
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self._authorized():
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        parsed = urlparse(self.path)
        body = self._body()
        if parsed.path == "/runtime/outbox":
            status, validation = validate_orchestration(body)
            if status != 200:
                self._send(status, validation)
                return
            try:
                self._send(202, {"ok": True, "queued": append_outbox(body), "write_mode": "postgres"})
            except Exception as exc:
                logging.exception("runtime outbox failed")
                self._send(500, {"ok": False, "error": "runtime_outbox_failed", "detail": str(exc), "source_of_truth": "postgres"})
            return
        if parsed.path == "/tasks/enqueue":
            event = {"event_type": "task_enqueue", "to_status": "ready", **body}
            status, validation = validate_orchestration(event)
            if status != 200:
                self._send(status, validation)
                return
            try:
                self._send(202, {"ok": True, "task": enqueue_task(body), "started": False, "source_of_truth": "postgres"})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": "task_enqueue_validation_failed", "detail": str(exc), "source_of_truth": "postgres"})
            except Exception as exc:
                logging.exception("task enqueue failed")
                self._send(500, {"ok": False, "error": "task_enqueue_failed", "detail": str(exc), "source_of_truth": "postgres"})
            return
        if parsed.path == "/tasks/claim":
            result, error = claim_task(body)
            self._send(409 if error else 200, {"ok": not error, "claim": result, "error": error})
            return
        if parsed.path == "/tasks/heartbeat":
            result, error = heartbeat_task(body)
            self._send(409 if error else 200, {"ok": not error, "heartbeat": result, "error": error})
            return
        if parsed.path == "/tasks/complete":
            result, error = complete_task(body)
            self._send(409 if error else 200, {"ok": not error, "result": result, "error": error})
            return
        if parsed.path == "/scheduler/reap-stale":
            self._send(200, {"ok": True, "recovery": reap_stale(body)})
            return
        if parsed.path == "/tasks/restart-blocked":
            try:
                self._send(200, {"ok": True, "result": restart_blocked_tasks(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/parent-return/lock":
            try:
                result, error = acquire_parent_return_lock(body)
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
                return
            self._send(409 if error else 200, {"ok": not error, "lock": result, "error": error})
            return
        if parsed.path == "/runtime/archive-run":
            try:
                self._send(200, {"ok": True, "result": archive_run(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/runtime/delete-run":
            try:
                self._send(200, {"ok": True, "result": delete_run(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/runtime/cleanup-selected-folder":
            try:
                self._send(200, {"ok": True, "result": cleanup_selected_folder(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/runtime/restore-run-files":
            try:
                self._send(200, {"ok": True, "result": restore_run_files(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        self._send(404, {"ok": False, "error": "not found"})


def main():
    setup_schema()
    host = os.environ.get("CODEFACTORY_API_HOST", "127.0.0.1")
    port = int(os.environ.get("CODEFACTORY_API_PORT", "8711"))
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"CodeFactory backend listening on http://{host}:{port} using postgres")
    server.serve_forever()


if __name__ == "__main__":
    main()
