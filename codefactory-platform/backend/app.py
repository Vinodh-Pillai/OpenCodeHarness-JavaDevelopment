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

from chain_policy import ALLOWED_HANDOFFS, STATE_TRANSITIONS, STAGE_TRANSITIONS
from dashboard_ui import dashboard_html


logging.basicConfig(level=logging.INFO, format="[backend] %(asctime)s %(levelname)s %(message)s")
ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SELECTED_FOLDER = Path(os.environ.get("CODEFACTORY_SELECTED_FOLDER") or os.getcwd() or ROOT).resolve()
def default_runtime_home():
    if os.environ.get("CODEFACTORY_RUNTIME_HOME"):
        return Path(os.environ["CODEFACTORY_RUNTIME_HOME"]).resolve()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "CodeFactory"
    return Path(os.environ.get("XDG_STATE_HOME") or (Path.home() / ".local" / "state")) / "codefactory"


RUNTIME_HOME = default_runtime_home()
RUNTIME = RUNTIME_HOME / "service"
DASHBOARD = RUNTIME / "dashboard" / "task-matrix.json"
LOG_DIR = RUNTIME / "scheduler" / "logs"
HANDOFF_DIR = RUNTIME / "handoffs"
PROJECT_REGISTRY = RUNTIME / "project-registry.json"
SCHEMA = ROOT / "codefactory-platform" / "backend" / "schema.sql"
CLAIMABLE_STATUSES = {"ready", "retrying"}
DB_STARTUP_STATUS = {"ok": False, "error": "schema not initialized", "checked_at": None}


RECEIPT_REQUIRED_EVENTS = {"task_result", "review_decision", "approval", "failure"}


def required_token():
    token = os.environ.get("CODEFACTORY_API_TOKEN") or "local-dev"
    return token


def pg_url():
    return os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"


def connect():
    return psycopg.connect(pg_url(), row_factory=dict_row, connect_timeout=int(os.environ.get("CODEFACTORY_PG_CONNECT_TIMEOUT_SECONDS") or "3"))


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
    global DB_STARTUP_STATUS
    sql = SCHEMA.read_text(encoding="utf-8")
    for attempt in range(3):
        try:
            with connect() as conn:
                conn.execute(sql)
            DB_STARTUP_STATUS = {"ok": True, "error": None, "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
            return
        except psycopg.errors.DeadlockDetected:
            if attempt == 2:
                raise
            time.sleep(0.5 * (attempt + 1))
        except Exception as error:
            DB_STARTUP_STATUS = {"ok": False, "error": str(error), "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
            if attempt == 2:
                return
            time.sleep(0.5 * (attempt + 1))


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


def safe_run_name(run_id):
    return "".join(ch if ch.isalnum() or ch in "_.-" else "-" for ch in str(run_id or "unknown"))


def selected_runtime_root(selected_folder=None, run_id=None):
    if selected_folder and run_id:
        return Path(resolve_selected_folder(selected_folder)) / ".agent-runtime" / "runs" / safe_run_name(run_id) / "current"
    if selected_folder:
        return Path(resolve_selected_folder(selected_folder)) / ".agent-runtime" / "current"
    return RUNTIME


def legacy_selected_runtime_root(selected_folder):
    return Path(resolve_selected_folder(selected_folder)) / ".agent-runtime" / "current"


def selected_run_runtime_rel(run_id, rel=""):
    prefix = f".agent-runtime/runs/{safe_run_name(run_id)}/current"
    return f"{prefix}/{rel}" if rel else prefix


def normalize_runtime_ref(value):
    return str(value or "").strip().replace("\\", "/")


def runtime_rel_under_current(ref, run_id=None):
    text = normalize_runtime_ref(ref)
    legacy_prefix = ".agent-runtime/current/"
    if text.startswith(legacy_prefix):
        return text[len(legacy_prefix):]
    marker = "/current/"
    if text.startswith(".agent-runtime/runs/") and marker in text:
        return text.split(marker, 1)[1]
    return None


def canonical_selected_runtime_ref(selected_folder, run_id, ref, copy_if_safe=True):
    text = normalize_runtime_ref(ref)
    rel = runtime_rel_under_current(text, run_id)
    if not rel or not run_id:
        return text
    selected = Path(resolve_selected_folder(selected_folder)).resolve()
    run_path = selected / selected_run_runtime_rel(run_id, rel)
    legacy_path = selected / ".agent-runtime" / "current" / rel
    if not run_path.exists() and legacy_path.exists() and copy_if_safe:
        try:
            run_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(legacy_path, run_path)
        except Exception:
            return f".agent-runtime/current/{rel}"
    if run_path.exists():
        return selected_run_runtime_rel(run_id, rel)
    if legacy_path.exists():
        return f".agent-runtime/current/{rel}"
    return selected_run_runtime_rel(run_id, rel)


def canonicalize_runtime_refs(value, selected_folder, run_id):
    if isinstance(value, str):
        return canonical_selected_runtime_ref(selected_folder, run_id, value)
    if isinstance(value, list):
        return [canonicalize_runtime_refs(item, selected_folder, run_id) for item in value]
    if isinstance(value, dict):
        return {key: canonicalize_runtime_refs(item, selected_folder, run_id) for key, item in value.items()}
    return value


def run_runtime_root(run_id):
    return RUNTIME_HOME / "runs" / safe_run_name(run_id)


def runtime_root_for_run_or_selected(run_id=None, selected_folder=None):
    if run_id:
        return run_runtime_root(run_id)
    return selected_runtime_root(selected_folder)


def selected_runtime_root_for_task(run_id=None, selected_folder=None):
    return selected_runtime_root(selected_folder, run_id) if selected_folder and run_id else selected_runtime_root(selected_folder)


def runtime_path_for(selected_folder, *parts):
    return selected_runtime_root(selected_folder).joinpath(*parts)


def runtime_path_for_run(run_id, *parts):
    return run_runtime_root(run_id).joinpath(*parts)


def selected_relative(path, selected_folder=None):
    folder = RUNTIME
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


def parse_orchestration_receipt(value):
    if not value:
        return None
    try:
        receipt = json.loads(value) if isinstance(value, str) else value
    except Exception:
        return None
    return receipt if isinstance(receipt, dict) else None


def parse_timestamp(value):
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace("Z", "+00:00")
    try:
        from datetime import datetime
        return datetime.fromisoformat(text).timestamp()
    except Exception:
        return 0


def validate_allowed_receipt(body, expected_action=None):
    receipt = parse_orchestration_receipt(body.get("orchestration_receipt"))
    if not receipt:
        return deny("orchestration_receipt must be parsed JSON from cf_orchestrator_evaluate_transition")
    if receipt.get("allowed") is not True or receipt.get("decision") not in {"allow", None}:
        return deny("orchestration_receipt is not an allowed transition receipt")
    if expected_action and receipt.get("action") and receipt.get("action") != expected_action:
        return deny(f"orchestration_receipt action mismatch: expected {expected_action}, got {receipt.get('action')}")
    if receipt.get("expires_at") and parse_timestamp(receipt.get("expires_at")) <= time.time():
        return deny("orchestration_receipt is expired")
    for body_key, receipt_key in [("run_id", "run_id"), ("task_id", "task_id"), ("from_agent", "from_role"), ("to_agent", "to_role"), ("from_status", "from_status"), ("to_status", "to_status"), ("workflow_stage", "from_workflow_stage"), ("next_workflow_stage", "to_workflow_stage")]:
        if body.get(body_key) and receipt.get(receipt_key) and body.get(body_key) != receipt.get(receipt_key):
            return deny(f"orchestration_receipt {receipt_key} mismatch")
    if expected_action == "record_handoff":
        if receipt.get("from_status") and receipt.get("from_status") != "running":
            return deny("record_handoff receipt must start from running status")
        if receipt.get("to_status") and receipt.get("to_status") != "handoff":
            return deny("record_handoff receipt must transition to handoff status")
    return 200, {"ok": True, "receipt": receipt}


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
        raise ValueError("route_only is disabled for receiver tasks; every spawned role must produce a terminal artifact")
    if "route_only" in body or "route_only" in metadata:
        return False
    return False


def task_category_for(body, metadata, route_only):
    if route_only:
        return "route_only"
    category = metadata.get("task_category") or body.get("task_category")
    if category in {"route_only", "planning_route"}:
        return "standard"
    if category:
        return category
    role = body.get("role") or body.get("to_agent") or body.get("agent_role")
    if role in {"visioner", "primary-planner", "principal-product-owner", "principal-planner", "pir-initiator", "product-owner"}:
        return "planning"
    if role == "developer":
        return "implementation"
    if role in {"tester", "ui-tester", "test-lead", "e2e-runner"}:
        return "testing"
    if role in {"code-reviewer", "security-reviewer", "database-reviewer", "integration-agent"}:
        return "review"
    if role == "release-agent":
        return "release"
    return "standard"


def dedupe_strings(values):
    result = []
    for value in values or []:
        text = str(value or "").strip()
        if text and text not in result:
            result.append(text)
    return result


def derive_risk_verifiers(risk_route):
    required = dedupe_strings(risk_route.get("required_verifiers"))
    conditional = dedupe_strings(risk_route.get("conditional_verifiers") or risk_route.get("optional_verifiers"))
    if "code-reviewer" not in required:
        required.append("code-reviewer")
    if risk_route.get("security_impact") and "security-reviewer" not in required:
        required.append("security-reviewer")
    if risk_route.get("db_impact") and "database-reviewer" not in required:
        required.append("database-reviewer")
    if risk_route.get("contract_impact") and "integration-agent" not in required:
        required.append("integration-agent")
    if risk_route.get("ui_impact") and "ui-tester" not in required and "ui-tester" not in conditional:
        conditional.append("ui-tester")
    if risk_route.get("deployment_impact") and "release-agent" not in required and "release-agent" not in conditional:
        conditional.append("release-agent")
    return required, conditional


def normalize_risk_route(body, metadata):
    role = body.get("role") or body.get("to_agent") or body.get("agent_role")
    if role != "developer":
        return metadata
    risk_route = body.get("risk_route") or metadata.get("risk_route")
    if not isinstance(risk_route, dict):
        raise ValueError("developer enqueue requires risk_route")
    for field in ("risk_class", "change_type", "blast_radius", "rollback_required"):
        if risk_route.get(field) in (None, "", []):
            raise ValueError(f"developer enqueue risk_route missing {field}")
    required, conditional = derive_risk_verifiers(risk_route)
    normalized = {**risk_route, "required_verifiers": required, "conditional_verifiers": conditional, "optional_verifiers": dedupe_strings(risk_route.get("optional_verifiers") or conditional)}
    metadata["risk_route"] = normalized
    metadata["required_verifiers"] = required
    metadata["conditional_verifiers"] = conditional
    return metadata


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


def handoff_packet_for_enqueue(body, run_id, task_id, parent_task_id, visioner_task_id, iteration, spawn_required):
    handoff_id = body.get("handoff_id") or f"handoff-{uuid.uuid4()}"
    safe_task = safe_name(task_id)
    packet_rel = selected_run_runtime_rel(run_id, f"handoffs/pending/{safe_task}.json")
    selected_folder = normalize_selected_folder(body.get("selected_folder"))
    packet_path = Path(selected_folder).resolve() / packet_rel
    terminal_artifact = body.get("terminal_artifact") or (body.get("metadata") or {}).get("terminal_artifact")
    if not terminal_artifact:
        artifacts_created = body.get("artifacts_created") or (body.get("metadata") or {}).get("artifacts_created") or []
        if isinstance(artifacts_created, list) and artifacts_created:
            terminal_artifact = artifacts_created[0]
    terminal_artifact = canonical_selected_runtime_ref(selected_folder, run_id, terminal_artifact) if terminal_artifact else terminal_artifact
    packet = {
        "type": "handoff_packet",
        "handoff_id": handoff_id,
        "run_id": run_id,
        "parent_task_id": parent_task_id,
        "visioner_task_id": visioner_task_id,
        "iteration": iteration,
        "task_id": task_id,
        "from_agent": body.get("from_agent"),
        "to_agent": body.get("to_agent"),
        "workflow_stage": body.get("workflow_stage") or "unknown",
        "next_workflow_stage": body.get("next_workflow_stage") or "unknown",
        "spawn_required": spawn_required,
        "terminal_artifact": terminal_artifact,
        "artifacts": canonicalize_runtime_refs(declared_artifact_paths(body), selected_folder, run_id),
        "artifacts_created": canonicalize_runtime_refs(body.get("artifacts_created") or (body.get("metadata") or {}).get("artifacts_created") or [], selected_folder, run_id),
        "inputs_read": canonicalize_runtime_refs(body.get("inputs_read") or (body.get("metadata") or {}).get("inputs_read") or [], selected_folder, run_id),
        "source_citations": canonicalize_runtime_refs(body.get("source_citations") or (body.get("metadata") or {}).get("source_citations") or [], selected_folder, run_id),
        "acceptance_criteria": body.get("acceptance_criteria") or [],
        "read_scope": body.get("read_scope") or [],
        "edit_scope": body.get("edit_scope") or [],
        "execute_scope": body.get("execute_scope") or [],
        "required_action": body.get("required_action") or "Continue valid CodeFactory handoff.",
        "pickup_instructions": "Read this handoff packet first, then read terminal_artifact before doing role work.",
    }
    write_json(packet_path, packet)
    return handoff_id, packet_rel, packet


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
        ref = canonical_selected_runtime_ref(selected_folder, body.get("run_id"), artifact_path)
        candidate = Path(ref)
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
        decorate_pii_fields(task)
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
    pii_lanes, parallel_pii_summary = build_parallel_pii_state(tasks)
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
        "pii_lanes": pii_lanes,
        "parallel_pii_summary": parallel_pii_summary,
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
    target = runtime_path_for_run(tasks[0]["run_id"], "dashboard", "task-matrix.json") if tasks else runtime_path_for(None, "dashboard", "task-matrix.json")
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


def decorate_pii_fields(task):
    metadata = to_json(task.get("metadata")) or {}
    task["metadata"] = metadata
    policy = metadata.get("parallel_pii_policy") if isinstance(metadata.get("parallel_pii_policy"), dict) else {}
    task["active_pii_id"] = metadata.get("active_pii_id") or metadata.get("pii_id")
    task["active_pii_ids"] = metadata.get("active_pii_ids") or []
    task["cohort_id"] = metadata.get("cohort_id") or policy.get("cohort_id")
    task["delivery_mode"] = metadata.get("delivery_mode")
    task["parallel_pii_policy"] = policy or metadata.get("parallel_pii_policy") or {}
    task["max_active_piis"] = metadata.get("max_active_piis") or 1
    return task


def build_parallel_pii_state(tasks):
    pii_map = {}
    for task in tasks:
        metadata = task.get("metadata") if isinstance(task.get("metadata"), dict) else {}
        pii_id = task.get("active_pii_id") or metadata.get("active_pii_id") or metadata.get("pii_id") or "unassigned"
        policy = metadata.get("parallel_pii_policy") if isinstance(metadata.get("parallel_pii_policy"), dict) else {}
        cohort_id = task.get("cohort_id") or metadata.get("cohort_id") or policy.get("cohort_id") or "single"
        run_id = task.get("run_id") or "unknown"
        lane_key = f"{run_id}::{cohort_id}::{pii_id}"
        lane = pii_map.setdefault(lane_key, {"run_id": run_id, "cohort_id": cohort_id, "pii_id": pii_id, "active_pii_id": pii_id, "delivery_mode": task.get("delivery_mode") or metadata.get("delivery_mode") or "incremental_pii", "active_task_count": 0, "blocked_task_count": 0, "done_task_count": 0, "roles": [], "tasks": []})
        if task.get("status") in {"ready", "retrying", "claimed", "running", "handoff", "review"}:
            lane["active_task_count"] += 1
        if task.get("status") == "blocked":
            lane["blocked_task_count"] += 1
        if task.get("status") == "done":
            lane["done_task_count"] += 1
        role = task.get("owner_role") or task.get("role")
        if role and role not in lane["roles"]:
            lane["roles"].append(role)
        lane["tasks"].append(task.get("task_id"))
    lanes = sorted(pii_map.values(), key=lambda item: (str(item.get("run_id") or ""), str(item.get("cohort_id") or ""), str(item.get("active_pii_id") or "")))
    summary = {
        "active_lanes": len([lane for lane in lanes if lane["active_task_count"]]),
        "blocked_lanes": len([lane for lane in lanes if lane["blocked_task_count"]]),
        "done_lanes": len([lane for lane in lanes if lane["done_task_count"] and not lane["active_task_count"] and not lane["blocked_task_count"]]),
        "active_task_count": sum(lane["active_task_count"] for lane in lanes),
        "blocked_task_count": sum(lane["blocked_task_count"] for lane in lanes),
        "done_task_count": sum(lane["done_task_count"] for lane in lanes),
        "cohorts": sorted({lane["cohort_id"] for lane in lanes if lane.get("cohort_id")}),
        "run_scoped": True,
    }
    return lanes, summary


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


def session_artifact_path(task_id, role, selected_folder=None, run_id=None):
    return runtime_root_for_run_or_selected(run_id, selected_folder) / "sessions" / task_id / f"{role}.json"


def write_session_artifact(task):
    path = session_artifact_path(task["task_id"], task["role"], task.get("selected_folder"), task.get("run_id"))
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
    return str(path.resolve().relative_to(run_runtime_root(task.get("run_id")))).replace("\\", "/") if task.get("run_id") else selected_relative(path, task.get("selected_folder"))


def write_handoff_mirror(handoff_id, body):
    task_id = body["task_id"]
    selected_folder = body.get("selected_folder")
    path = runtime_root_for_run_or_selected(body.get("run_id"), selected_folder) / "handoffs" / f"{task_id}.json"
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
    return str(path.resolve().relative_to(run_runtime_root(body.get("run_id")))).replace("\\", "/") if body.get("run_id") else selected_relative(path, selected_folder)


def load_sessions(conn):
    sessions = rows(conn.execute("select task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, claim_id, worker_id, session_id, attempt, created_at, started_at, heartbeat_at, lease_expires_at, updated_at from tasks where session_id is not null order by updated_at desc limit 500"))
    for item in sessions:
        decorate_runtime_row(item)
        item["artifact_path"] = str(session_artifact_path(item["task_id"], item["role"], item.get("selected_folder"), item.get("run_id")).resolve().relative_to(run_runtime_root(item.get("run_id")))).replace("\\", "/") if item.get("run_id") else selected_relative(session_artifact_path(item["task_id"], item["role"], item.get("selected_folder")), item.get("selected_folder"))
    return sessions


def load_task_queue(conn):
    tasks = rows(conn.execute("select task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, claim_id, worker_id, session_id, attempt, max_retries, metadata, created_at, started_at, heartbeat_at, lease_expires_at, updated_at from tasks order by updated_at desc limit 500"))
    return [decorate_pii_fields(decorate_runtime_row(task)) for task in tasks]


def pilot_terminal_status(conn, run_id):
    run = conn.execute("select * from runs where run_id=%s limit 1", [run_id]).fetchone()
    if not run:
        return {"ok": False, "terminal": False, "can_stop": False, "error": "run_not_found", "run_id": run_id, "required_next_action": "spawn_exactly_one_bounded_pilot_subagent"}
    run = dict(run)
    run_metadata = to_json(run.get("metadata")) or {}
    tasks = rows(conn.execute("select task_id, role, status, workflow_stage, next_workflow_stage, metadata, updated_at from tasks where run_id=%s order by updated_at desc", [run_id]))
    active_statuses = {"planned", "ready", "claimed", "running", "handoff", "review", "retrying", "rejected"}
    recoverable_blockers = []
    hard_stop_blockers = []
    for task in tasks:
        metadata = to_json(task.get("metadata")) or {}
        blocker = metadata.get("blocked_context") if isinstance(metadata, dict) else None
        if task.get("status") == "blocked" and isinstance(blocker, dict) and blocker.get("hard_stop") is True:
            hard_stop_blockers.append(task)
        elif task.get("status") == "blocked":
            recoverable_blockers.append(task)
    active_tasks = [task for task in tasks if task.get("status") in active_statuses]
    closed_pii = sorted({str(task.get("workflow_stage") or task.get("next_workflow_stage") or "") for task in tasks if task.get("status") == "done" and str(task.get("next_workflow_stage") or task.get("workflow_stage") or "") in {"closed", "product_owner_closure"}})
    mission_complete = run.get("status") == "completed" and run.get("outcome") == "success" and bool(run_metadata.get("mission_terminal") or run_metadata.get("all_piis_closed"))
    terminal = bool(mission_complete or hard_stop_blockers or run_metadata.get("user_stop_requested"))
    if terminal:
        next_action = "none"
    elif active_tasks:
        next_action = "spawn_exactly_one_bounded_pilot_monitor_subagent"
    elif recoverable_blockers:
        next_action = "spawn_exactly_one_bounded_pilot_recovery_subagent"
    else:
        next_action = "spawn_exactly_one_bounded_pilot_continuation_subagent"
    return {
        "ok": True,
        "run_id": run_id,
        "terminal": terminal,
        "can_stop": terminal,
        "final_response_forbidden": not terminal,
        "required_next_action": next_action,
        "terminal_reasons": {
            "mission_complete": mission_complete,
            "hard_stop_blockers": [task.get("task_id") for task in hard_stop_blockers],
            "user_stop_requested": bool(run_metadata.get("user_stop_requested")),
        },
        "active_tasks": [{"task_id": task.get("task_id"), "role": task.get("role"), "status": task.get("status")} for task in active_tasks[:25]],
        "recoverable_blockers": [{"task_id": task.get("task_id"), "role": task.get("role"), "status": task.get("status")} for task in recoverable_blockers[:25]],
        "closed_stage_markers": closed_pii,
        "rule": "pilot_mode requires exactly one bounded subagent after every non-terminal receipt",
    }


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
        metadata = normalize_risk_route(body, metadata)
        required_action = str(body.get("required_action") or "")
        retry_context = metadata.get("retry_context") if isinstance(metadata.get("retry_context"), dict) else None
        body_retry_count = int(body.get("retry_count") or body.get("attempt") or 0)
        if body_retry_count > 0 or metadata.get("retry_model_override") or "retry_model_override" in required_action or "model_override" in required_action or "-retry-" in task_id or retry_context:
            metadata["retry_model_override"] = str(metadata.get("retry_model_override") or (retry_context or {}).get("model_override") or "openai/gpt-5.5")
            metadata.setdefault("retry_context", {"summary": "retry override inferred during scheduler enqueue", "model_override": metadata["retry_model_override"]})
        metadata["route_only"] = route_only_from(body, metadata_input)
        metadata["task_category"] = task_category_for(body, metadata_input, metadata["route_only"])
        metadata.setdefault("work_label", positive_work_label(run_id))
        metadata.setdefault("display_name", f"{run_id} · {metadata['work_label']}")
        conn.execute("insert into runs(run_id, selected_folder, root_task_id, iteration, visioner_task_id, previous_run_id, status, metadata) values (%s,%s,%s,%s,%s,%s,'active',%s::jsonb) on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder, root_task_id=coalesce(runs.root_task_id, excluded.root_task_id), iteration=excluded.iteration, visioner_task_id=excluded.visioner_task_id, previous_run_id=excluded.previous_run_id, metadata=runs.metadata || excluded.metadata", [run_id, selected_folder, body.get("root_task_id") or parent_task_id, iteration, visioner_task_id, previous["run_id"] if previous else body.get("previous_run_id"), json.dumps(metadata)])
        if body.get("from_agent") == "visioner" and body.get("to_agent") == "primary-planner" and not parent_task_id:
            parent_task_id = visioner_task_id
            conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, required_action, acceptance_criteria, metadata) values (%s,%s,null,%s,%s,'visioner',%s,'done','intake','delegated_to_primary_planner','Intake captured and delegated to primary-planner','[]'::jsonb,%s::jsonb) on conflict (task_id) do update set status='done', updated_at=now()", [parent_task_id, run_id, visioner_task_id, iteration, selected_folder, json.dumps({"source_of_truth": "postgres", "intake_parent": True})])
        spawn_required = spawn_required_from(body)
        handoff_id = body.get("handoff_id") or f"handoff-{uuid.uuid4()}"
        packet_rel = None
        packet = None
        if body.get("from_agent") and body.get("to_agent"):
            handoff_id, packet_rel, packet = handoff_packet_for_enqueue(body, run_id, task_id, parent_task_id, visioner_task_id, iteration, spawn_required)
            metadata["handoff_id"] = handoff_id
            metadata["handoff_packet_path"] = packet_rel
            if packet.get("terminal_artifact"):
                metadata["terminal_artifact"] = packet["terminal_artifact"]
            metadata["artifacts_created"] = packet.get("artifacts_created") or []
            metadata["inputs_read"] = packet.get("inputs_read") or []
            metadata["source_citations"] = packet.get("source_citations") or []
        task = conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,%s) on conflict (task_id) do update set status='ready', parent_task_id=excluded.parent_task_id, visioner_task_id=excluded.visioner_task_id, iteration=excluded.iteration, role=excluded.role, selected_folder=excluded.selected_folder, required_action=excluded.required_action, acceptance_criteria=excluded.acceptance_criteria, metadata=excluded.metadata, spawn_required=excluded.spawn_required, updated_at=now() returning *", [task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, body.get("workflow_stage"), body.get("next_workflow_stage"), json.dumps(body.get("read_scope", [])), json.dumps(body.get("edit_scope", [])), json.dumps(body.get("execute_scope", [])), body.get("required_action", ""), json.dumps(body.get("acceptance_criteria", [])), int(body.get("max_retries", 10)), json.dumps(metadata), spawn_required]).fetchone()
        task = decorate_runtime_row(dict(task))
        if body.get("from_agent") and body.get("to_agent"):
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


def create_verification_cohort(body):
    for field in ("cohort_id", "run_id", "source_task_id", "required_verifiers"):
        if not body.get(field):
            raise ValueError(f"{field} is required")
    optional_verifiers = body.get("optional_verifiers") or body.get("conditional_verifiers") or []
    with connect() as conn:
        row = conn.execute("insert into verification_cohorts(cohort_id, run_id, source_task_id, status, required_verifiers, optional_verifiers, conditional_verifiers, fanin_policy, metadata) values (%s,%s,%s,'pending',%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb) on conflict (cohort_id) do update set required_verifiers=excluded.required_verifiers, optional_verifiers=excluded.optional_verifiers, conditional_verifiers=excluded.conditional_verifiers, fanin_policy=excluded.fanin_policy, metadata=verification_cohorts.metadata || excluded.metadata, updated_at=now() returning *", [body["cohort_id"], body["run_id"], body["source_task_id"], json.dumps(body.get("required_verifiers") or []), json.dumps(optional_verifiers), json.dumps(body.get("conditional_verifiers") or optional_verifiers), body.get("fanin_policy") or "all_required_pass_optional_high_severity_blocks", json.dumps(body.get("metadata") or {})]).fetchone()
        return dict(row)


def record_verifier_receipt(body):
    for field in ("cohort_id", "run_id", "task_id", "role", "verdict"):
        if not body.get(field):
            raise ValueError(f"{field} is required")
    receipt_id = body.get("receipt_id") or f"receipt-{body['cohort_id']}-{body['role']}"
    with connect() as conn:
        cohort = conn.execute("select * from verification_cohorts where cohort_id=%s", [body["cohort_id"]]).fetchone()
        if not cohort:
            raise ValueError("verification cohort not found")
        allowed_roles = set((to_json(cohort.get("required_verifiers")) or []) + (to_json(cohort.get("optional_verifiers")) or []) + (to_json(cohort.get("conditional_verifiers")) or []))
        if body["role"] not in allowed_roles:
            raise ValueError("verifier role is not registered for cohort")
        row = conn.execute("insert into verifier_receipts(receipt_id, cohort_id, run_id, task_id, role, verdict, evidence, findings, metadata) values (%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s::jsonb) on conflict (cohort_id, role) do update set receipt_id=excluded.receipt_id, task_id=excluded.task_id, verdict=excluded.verdict, evidence=excluded.evidence, findings=excluded.findings, metadata=verifier_receipts.metadata || excluded.metadata returning *", [receipt_id, body["cohort_id"], body["run_id"], body["task_id"], body["role"], body["verdict"], json.dumps(body.get("evidence") or []), json.dumps(body.get("findings") or []), json.dumps(body.get("metadata") or {})]).fetchone()
        return dict(row)


def has_high_severity_finding(findings):
    for finding in findings or []:
        if isinstance(finding, dict) and str(finding.get("severity") or "").lower() in {"critical", "high", "blocker"}:
            return True
    return False


def fanin_verification_cohort(body):
    cohort_id = body.get("cohort_id")
    if not cohort_id:
        raise ValueError("cohort_id is required")
    with connect() as conn:
        cohort = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
        if not cohort:
            raise ValueError("verification cohort not found")
        receipts = rows(conn.execute("select * from verifier_receipts where cohort_id=%s", [cohort_id]))
        receipt_roles = {row["role"] for row in receipts}
        required = to_json(cohort.get("required_verifiers")) or []
        optional = to_json(cohort.get("optional_verifiers")) or to_json(cohort.get("conditional_verifiers")) or []
        missing = [role for role in required if role not in receipt_roles]
        required_receipts = [row for row in receipts if row["role"] in required]
        optional_receipts = [row for row in receipts if row["role"] in optional]
        required_verdicts = [row["verdict"] for row in required_receipts]
        optional_high_blockers = [row for row in optional_receipts if row["verdict"] == "blocked" or has_high_severity_finding(to_json(row.get("findings")) or [])]
        verdict = "blocked" if missing or any(v == "blocked" for v in required_verdicts) or optional_high_blockers else "changes_required" if any(v == "changes_required" for v in required_verdicts) else "pass"
        source_task_transition_ready = verdict == "pass" and not missing
        fanin_id = body.get("fanin_id") or f"fanin-{cohort_id}"
        metadata = {**(body.get("metadata") or {}), "source_task_transition_ready": source_task_transition_ready}
        blocking_findings = {"missing_required_verifiers": missing, "optional_high_severity_blockers": [row["receipt_id"] for row in optional_high_blockers]}
        row = conn.execute("insert into verification_fanin_receipts(fanin_id, cohort_id, run_id, source_task_id, verdict, verifier_receipts, blocking_findings, merged_fix_packet, closure_recommendation, metadata) values (%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s,%s,%s::jsonb) on conflict (fanin_id) do update set verdict=excluded.verdict, verifier_receipts=excluded.verifier_receipts, blocking_findings=excluded.blocking_findings, metadata=verification_fanin_receipts.metadata || excluded.metadata returning *", [fanin_id, cohort_id, cohort["run_id"], cohort["source_task_id"], verdict, json.dumps([row["receipt_id"] for row in receipts]), json.dumps(blocking_findings), body.get("merged_fix_packet"), body.get("closure_recommendation"), json.dumps(metadata)]).fetchone()
        conn.execute("update verification_cohorts set status=%s, updated_at=now() where cohort_id=%s", [verdict, cohort_id])
        return dict(row)


def pii_status_index(run_id):
    if not run_id:
        raise ValueError("run_id is required")
    with connect() as conn:
        return rows(conn.execute("select * from pii_status_index where run_id=%s order by pii_id, cohort_id", [run_id]))


def activate_pii_gate(body):
    for field in ("run_id", "pii_id"):
        if not body.get(field):
            raise ValueError(f"{field} is required")
    cohort_id = body.get("cohort_id") or "single"
    status = "active" if body.get("activation_gate_passed", True) else "blocked"
    activation_state = "active" if status == "active" else "blocked"
    with connect() as conn:
        row = conn.execute("insert into pii_status_index(run_id, pii_id, cohort_id, status, activation_state, dependency_state, activation_gate_artifact, metadata) values (%s,%s,%s,%s,%s,%s,%s,%s::jsonb) on conflict (run_id, pii_id, cohort_id) do update set status=excluded.status, activation_state=excluded.activation_state, dependency_state=excluded.dependency_state, activation_gate_artifact=excluded.activation_gate_artifact, metadata=pii_status_index.metadata || excluded.metadata, updated_at=now() returning *", [body["run_id"], body["pii_id"], cohort_id, status, activation_state, body.get("dependency_state") or "dependency_safe", body.get("activation_gate_artifact"), json.dumps(body.get("metadata") or {})]).fetchone()
        return dict(row)


def reap_stale(body):
    with connect() as conn:
        query = """
            select *
            from tasks
            where (
              status in ('claimed','running')
              or (
                status='blocked'
                and attempt < max_retries
                and coalesce(metadata->'blocked_context'->>'failure_class', metadata->'retry_context'->>'failure_class') in ('missing_handoff','stuck_subagent','invalid_handoff_artifact')
              )
            )
        """
        params = []
        if body.get("task_id"):
            query += " and task_id=%s"
            params.append(body["task_id"])
        requeued, blocked = [], []
        for task in rows(conn.execute(query, params)):
            failure_id = f"failure-{uuid.uuid4()}"
            failure = {"failure_class": body.get("failure_class", "stuck_subagent"), "summary": body.get("reason") or "lease_expired_or_worker_stale", "recommended_strategy": body.get("recommended_strategy", "restart with prior attempt context")}
            if coalesce_failure_class := ((task.get("metadata") or {}).get("blocked_context") or {}).get("failure_class"):
                if coalesce_failure_class == "invalid_handoff_artifact":
                    failure["original_failure_class"] = coalesce_failure_class
                    failure["model_override"] = "openai/gpt-5.5"
            conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,%s,%s,'[]'::jsonb)", [failure_id, task["run_id"], task["task_id"], task["attempt"], failure["failure_class"], failure["summary"], task.get("heartbeat_at"), failure["recommended_strategy"]])
            if int(task.get("attempt") or 0) < int(task.get("max_retries") or os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or 10):
                conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                conn.execute("update handoffs set lifecycle_status='pending', claimed_at=null, completed_at=null where task_id=%s and lifecycle_status in ('claimed','failed')", [task["task_id"]])
                requeued.append(task["task_id"])
                notify_scheduler(conn, "task_requeued", task["task_id"], task.get("role"))
            else:
                conn.execute("update tasks set status='blocked', metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                blocked.append(task["task_id"])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_stale_recovered',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps(failure)])
        mark_dashboard_sync_pending(conn)
        return {"requeued": requeued, "blocked": blocked}


def scheduler_view():
    try:
        conn_ctx = connect()
    except Exception as error:
        return {"ok": False, "source_of_truth": "postgres", "degraded": True, "database": {"ok": False, "error": str(error), "startup": DB_STARTUP_STATUS}, "scheduler_state": {"status": "database_unavailable"}, "runs": [], "active_runs": [], "completed_runs": {"success": [], "failure": []}, "archives": [], "tasks": [], "handoffs": [], "attempts": [], "workers": [], "sessions": [], "events": []}
    with conn_ctx as conn:
        workers = rows(conn.execute("select * from worker_processes order by started_at desc limit 500"))
        for worker in workers:
            decorate_runtime_row(worker)
            metadata = to_json(worker.get("metadata")) or {}
            worker["resolved_selected_folder"] = metadata.get("resolved_selected_folder") or worker.get("resolved_selected_folder")
            worker["stdout_log"] = metadata.get("stdout_log") or f"scheduler/logs/{worker.get('worker_id')}.stdout.log"
            worker["stderr_log"] = metadata.get("stderr_log") or f"scheduler/logs/{worker.get('worker_id')}.stderr.log"
            worker["chat_log"] = metadata.get("chat_log") or f"scheduler/logs/{worker.get('worker_id')}.chat.log"
            worker["context_window_tokens"] = context_window_tokens(metadata)
        scheduler = rows(conn.execute("select * from scheduler_state order by updated_at desc limit 10"))
        run_rows = rows(conn.execute("select * from runs order by created_at desc limit 200"))
        for run in run_rows:
            decorate_runtime_row(run)
            run["elapsed_seconds"] = run.get("running_seconds") or run.get("age_seconds")
            run["context_window_tokens"] = context_window_tokens(run.get("metadata"))
        archives = rows(conn.execute("select * from run_archives order by created_at desc limit 200"))
        tasks = load_task_queue(conn)
        pii_lanes, parallel_pii_summary = build_parallel_pii_state(tasks)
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
            "tasks": tasks,
            "pii_lanes": pii_lanes,
            "parallel_pii_summary": parallel_pii_summary,
            "handoffs": rows(conn.execute("select * from handoffs order by created_at desc limit 500")),
            "attempts": rows(conn.execute("select * from task_attempts order by started_at desc limit 500")),
            "workers": workers,
            "sessions": load_sessions(conn),
            "events": rows(conn.execute("select * from task_events order by created_at desc limit 200")),
        }


def dashboard_summary():
    try:
        conn_ctx = connect()
    except Exception as error:
        return {"ok": False, "degraded": True, "database": {"ok": False, "error": str(error), "startup": DB_STARTUP_STATUS}, "task_counts": {}, "active_workers": [], "blocked_tasks": [], "retry_summary": {}, "scheduler_state": [{"status": "database_unavailable"}]}
    with conn_ctx as conn:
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


def reset_retry_budget(body):
    run_ids = body.get("run_ids") or ([body.get("run_id")] if body.get("run_id") else [])
    task_ids = body.get("task_ids") or ([body.get("task_id")] if body.get("task_id") else [])
    run_ids = [str(item) for item in run_ids if item]
    task_ids = [str(item) for item in task_ids if item]
    if not run_ids and not task_ids:
        raise ValueError("run_ids, run_id, task_ids, or task_id is required")
    max_retries = int(body.get("max_retries") or 100)
    if max_retries < 1 or max_retries > 1000:
        raise ValueError("max_retries must be between 1 and 1000")
    statuses = body.get("statuses") or ["blocked", "failed", "retrying", "ready"]
    statuses = [str(status) for status in statuses]
    allowed_statuses = {"blocked", "failed", "retrying", "ready"}
    if any(status not in allowed_statuses for status in statuses):
        raise ValueError("statuses may include only blocked, failed, retrying, ready")
    where = ["status = any(%s)"]
    params = [statuses]
    if run_ids:
        where.append("run_id = any(%s)")
        params.append(run_ids)
    if task_ids:
        where.append("task_id = any(%s)")
        params.append(task_ids)
    reason = body.get("reason") or "manual retry budget reset"
    retry_context = {"reason": reason, "reset_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "max_retries": max_retries, "model_override": "openai/gpt-5.5"}
    with connect() as conn:
        tasks = rows(conn.execute(
            f"""
            update tasks
               set status='ready',
                   attempt=0,
                   max_retries=%s,
                   claim_id=null,
                   worker_id=null,
                   session_id=null,
                   lease_expires_at=null,
                   started_at=null,
                   spawned_at=null,
                   metadata=jsonb_set(coalesce(metadata,'{{}}'::jsonb), '{{retry_context}}', %s::jsonb),
                   updated_at=now()
             where {' and '.join(where)}
             returning *
            """,
            [max_retries, json.dumps(retry_context), *params],
        ))
        for task in tasks:
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_retry_budget_reset',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps(retry_context)])
            notify_scheduler(conn, "task_requeued", task["task_id"], task.get("role"))
        mark_dashboard_sync_pending(conn)
        return {"reset": tasks, "count": len(tasks), "max_retries": max_retries}


def run_scoped_runtime_path(run_id, legacy_path):
    if not legacy_path or not isinstance(legacy_path, str):
        return legacy_path
    prefix = ".agent-runtime/current/"
    if legacy_path.startswith(".agent-runtime/runs/"):
        return legacy_path
    if legacy_path.startswith(prefix):
        return f".agent-runtime/runs/{safe_run_name(run_id)}/current/{legacy_path[len(prefix):]}"
    return legacy_path


def migrate_metadata_value(run_id, value):
    if isinstance(value, str):
        return run_scoped_runtime_path(run_id, value)
    if isinstance(value, list):
        return [migrate_metadata_value(run_id, item) for item in value]
    if isinstance(value, dict):
        return {key: migrate_metadata_value(run_id, item) for key, item in value.items()}
    return value


def migrate_text_value(run_id, value):
    if not isinstance(value, str):
        return value
    return value.replace(".agent-runtime/current/", f".agent-runtime/runs/{safe_run_name(run_id)}/current/")


def migrate_runtime_paths(body):
    run_ids = body.get("run_ids") or ([body.get("run_id")] if body.get("run_id") else [])
    run_ids = [str(item) for item in run_ids if item]
    if not run_ids:
        raise ValueError("run_ids or run_id is required")
    reason = body.get("reason") or "migrate selected runtime paths to run-scoped folders"
    now_text = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with connect() as conn:
        tasks = rows(conn.execute("select task_id, run_id, required_action, read_scope, edit_scope, execute_scope, acceptance_criteria, metadata from tasks where run_id = any(%s)", [run_ids]))
        updated_tasks = []
        for task in tasks:
            metadata = to_json(task.get("metadata")) or {}
            migrated = migrate_metadata_value(task["run_id"], metadata)
            migrated["selected_runtime_root"] = f".agent-runtime/runs/{safe_run_name(task['run_id'])}/current"
            migrated["legacy_selected_runtime_root"] = ".agent-runtime/current"
            migrated["runtime_path_migration"] = {"migrated_at": now_text, "reason": reason}
            required_action = migrate_text_value(task["run_id"], task.get("required_action") or "")
            read_scope = migrate_metadata_value(task["run_id"], to_json(task.get("read_scope")) or [])
            edit_scope = migrate_metadata_value(task["run_id"], to_json(task.get("edit_scope")) or [])
            execute_scope = migrate_metadata_value(task["run_id"], to_json(task.get("execute_scope")) or [])
            acceptance_criteria = migrate_metadata_value(task["run_id"], to_json(task.get("acceptance_criteria")) or [])
            if migrated != metadata or required_action != task.get("required_action") or read_scope != to_json(task.get("read_scope")) or edit_scope != to_json(task.get("edit_scope")) or execute_scope != to_json(task.get("execute_scope")) or acceptance_criteria != to_json(task.get("acceptance_criteria")):
                conn.execute("update tasks set metadata=%s::jsonb, required_action=%s, read_scope=%s::jsonb, edit_scope=%s::jsonb, execute_scope=%s::jsonb, acceptance_criteria=%s::jsonb, updated_at=now() where task_id=%s", [json.dumps(migrated), required_action, json.dumps(read_scope), json.dumps(edit_scope), json.dumps(execute_scope), json.dumps(acceptance_criteria), task["task_id"]])
                updated_tasks.append(task["task_id"])
                conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'runtime_paths_migrated',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"reason": reason, "selected_runtime_root": migrated["selected_runtime_root"]})])
        handoffs = rows(conn.execute("select handoff_id, run_id, payload from handoffs where run_id = any(%s)", [run_ids]))
        updated_handoffs = []
        for handoff in handoffs:
            payload = to_json(handoff.get("payload")) or {}
            migrated = migrate_metadata_value(handoff["run_id"], payload)
            migrated["selected_runtime_root"] = f".agent-runtime/runs/{safe_run_name(handoff['run_id'])}/current"
            migrated["legacy_selected_runtime_root"] = ".agent-runtime/current"
            migrated["runtime_path_migration"] = {"migrated_at": now_text, "reason": reason}
            if migrated != payload:
                conn.execute("update handoffs set payload=%s::jsonb where handoff_id=%s", [json.dumps(migrated), handoff["handoff_id"]])
                updated_handoffs.append(handoff["handoff_id"])
        mark_dashboard_sync_pending(conn)
        return {"updated_tasks": updated_tasks, "updated_task_count": len(updated_tasks), "updated_handoffs": updated_handoffs, "updated_handoff_count": len(updated_handoffs)}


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
            row = conn.execute("select a.*, t.selected_folder, t.run_id from task_attempts a join tasks t on t.task_id=a.task_id where a.task_id=%s and a.attempt=%s order by a.started_at desc limit 1", [task_id, int(attempt)]).fetchone()
        else:
            row = conn.execute("select a.*, t.selected_folder, t.run_id from task_attempts a join tasks t on t.task_id=a.task_id where a.task_id=%s order by a.attempt desc, a.started_at desc limit 1", [task_id]).fetchone()
    if not row:
        return {"ok": True, "task_id": task_id, "attempt": attempt, "log": "", "path": None, "empty": True, "empty_reason": "task attempt not found"}
    selected_folder = row.get("selected_folder")
    path = runtime_path_for_run(row.get("run_id"), "scheduler", "logs", f"{row.get('worker_id')}.{stream}.log") if row.get("worker_id") and row.get("run_id") else (runtime_path_for(selected_folder, "scheduler", "logs", f"{row.get('worker_id')}.{stream}.log") if row.get("worker_id") else None)
    log = tail_text(path) if path else ""
    fallback = row.get("bounded_logs") or ""
    display = log or fallback
    return {"ok": True, "task_id": task_id, "attempt": row.get("attempt"), "stream": stream, "path": str(path.resolve().relative_to(run_runtime_root(row.get("run_id")))).replace("\\", "/") if path and row.get("run_id") else (selected_relative(path, selected_folder) if path else None), "log": display, "from_bounded_logs": not bool(log) and bool(fallback), "empty": not bool(display)}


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
        if parsed.path == "/pii/status-index":
            if not self._authorized():
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            run_id = parse_qs(parsed.query).get("run_id", [""])[0]
            try:
                self._send(200, {"ok": True, "pii_status_index": pii_status_index(run_id)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path in {"/scheduler/state", "/api/scheduler"}:
            self._send(200, scheduler_view())
            return
        if parsed.path in {"/health", "/api/health"}:
            self._send(200, {"ok": True, "runtime_home": str(RUNTIME_HOME), "source_of_truth": "postgres"})
            return
        if parsed.path == "/api/dashboard/summary":
            self._send(200, dashboard_summary())
            return
        if parsed.path == "/api/pilot/terminal-status":
            query = parse_qs(parsed.query)
            run_id = query.get("run_id", [""])[0]
            if not run_id:
                self._send(400, {"ok": False, "error": "run_id is required", "final_response_forbidden": True, "required_next_action": "spawn_exactly_one_bounded_pilot_subagent"})
                return
            with connect() as conn:
                status = pilot_terminal_status(conn, run_id)
            self._send(200 if status.get("ok") else 404, status)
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
            worker = worker_rows[0] if worker_rows else {}
            path = runtime_path_for_run(worker.get("run_id"), "scheduler", "logs", f"{worker_id}.{stream}.log") if worker.get("run_id") else runtime_path_for(worker.get("selected_folder"), "scheduler", "logs", f"{worker_id}.{stream}.log")
            raw = query.get("raw", ["0"])[0] == "1"
            log, payload = log_payload_text(path)
            reason = log_empty_reason(worker_rows[0] if worker_rows else None, stream, payload)
            worker = decorate_runtime_row(worker_rows[0]) if worker_rows else {}
            metadata = to_json(worker.get("metadata")) or {}
            display_log = log
            display_tail = display_log[-default_log_tail_limit():]
            selected = worker.get("selected_folder") or metadata.get("resolved_selected_folder")
            body = {"ok": True, "worker_id": worker_id, "stream": stream, "path": selected_relative(path, selected), "empty": not bool(display_log), "empty_reason": reason, "display_log": display_tail, "payload_log": payload, "log": display_tail, "line_count": len(display_log.splitlines()), "truncated": len(display_log) > default_log_tail_limit(), "running_seconds": worker.get("running_seconds"), "age_seconds": worker.get("age_seconds"), "heartbeat_age_seconds": worker.get("heartbeat_age_seconds"), "context_window_tokens": context_window_tokens(metadata)}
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
            if body.get("from_agent") and body.get("to_agent") and body.get("from_agent") != body.get("to_agent"):
                status, validation = validate_allowed_receipt(body, "record_handoff")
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
        if parsed.path == "/verification/cohorts":
            try:
                self._send(200, {"ok": True, "cohort": create_verification_cohort(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/verification/receipts":
            try:
                self._send(200, {"ok": True, "receipt": record_verifier_receipt(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/verification/cohorts/fanin":
            try:
                self._send(200, {"ok": True, "fanin": fanin_verification_cohort(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/pii/activation-gate":
            try:
                self._send(200, {"ok": True, "pii": activate_pii_gate(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/scheduler/reap-stale":
            self._send(200, {"ok": True, "recovery": reap_stale(body)})
            return
        if parsed.path == "/pilot/assert-terminal":
            run_id = body.get("run_id")
            if not run_id:
                self._send(400, {"ok": False, "error": "run_id is required", "final_response_forbidden": True, "required_next_action": "spawn_exactly_one_bounded_pilot_subagent"})
                return
            with connect() as conn:
                status = pilot_terminal_status(conn, run_id)
            if status.get("can_stop"):
                self._send(200, status)
            else:
                self._send(409, status)
            return
        if parsed.path == "/tasks/restart-blocked":
            try:
                self._send(200, {"ok": True, "result": restart_blocked_tasks(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/tasks/reset-retry-budget":
            try:
                self._send(200, {"ok": True, "result": reset_retry_budget(body)})
            except ValueError as exc:
                self._send(400, {"ok": False, "error": str(exc)})
            return
        if parsed.path == "/tasks/migrate-runtime-paths":
            try:
                self._send(200, {"ok": True, "result": migrate_runtime_paths(body)})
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
