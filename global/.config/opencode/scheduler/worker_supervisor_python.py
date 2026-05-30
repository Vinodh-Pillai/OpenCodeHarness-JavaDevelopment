#!/usr/bin/env python3
import argparse
import hashlib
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

from chain_policy import UNAMBIGUOUS_NEXT_ROLE_BY_ROLE_STAGE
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
    ".agent-runtime/runs/",
    ".agent-dag/current/",
    "product/",
    "planning/",
    "engineering/",
    "developer/",
    "tests/",
    "docs/",
)
CANONICAL_TERMINAL_ARTIFACTS = {
    ("primary-planner", "delegated_to_primary_planner"): "planning/primary-planner-requirement-brief.md",
    ("principal-product-owner", "requirement_enrichment"): "product/{pii_id}-requirement-enrichment.md",
    ("principal-planner", "pii_planning"): "planning/{pii_id}-active-slice-plan.md",
    ("principal-engineer", "team_and_scope_design"): "engineering/{pii_id}-team-scope-design.md",
    ("pir-initiator", "pir_initiation"): "planning/{pii_id}-pir-initiation.md",
    ("product-owner", "story_enrichment"): "product/{pii_id}-story-context.md",
    ("staff-engineer", "team_lld"): "engineering/{pii_id}-team-lld.md",
    ("principal-engineer", "principal_technical_review"): "engineering/{pii_id}-principal-review.md",
    ("staff-engineer", "developer_ready_story"): "engineering/{pii_id}-developer-ready-packet.md",
    ("developer", "implementation"): "developer/{pii_id}-implementation-result.md",
    ("code-reviewer", "code_review"): "engineering/{pii_id}-code-review.md",
    ("tester", "functional_test"): "tests/{pii_id}-functional-test.md",
    ("ui-tester", "ui_ux_test"): "tests/{pii_id}-ui-ux-test.md",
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
WORK_UNIT_METADATA_FIELDS = (
    "cohort_id",
    "unit_id",
    "slice_id",
    "node_id",
    "context_packet_path",
    "worker_mode",
    "work_unit_receipt_only",
)
EXPLICIT_WORKER_MODES = {"developer_worker", "review_worker", "test_worker"}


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
    data = json.dumps(value, indent=2, default=str)
    last_error = None
    write_path = path
    if os.name == "nt":
        resolved = str(path.resolve())
        if not resolved.startswith("\\\\?\\"):
            write_path = Path("\\\\?\\" + resolved)
    for attempt in range(10):
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            write_path.write_text(data, encoding="utf-8")
            return
        except FileNotFoundError as error:
            # Selected-folder runtime mirrors can be touched by cleanup/recovery
            # while a worker is claiming. Recreate the parent and retry once
            # instead of killing the worker before it launches.
            last_error = error
            time.sleep(min(1.0, 0.1 * (attempt + 1)))
    raise last_error


def copytree_replace(source: Path, target: Path):
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target)


def catalog_fingerprint(source_opencode: Path, source_config: Path):
    digest = hashlib.sha256()
    for item in sorted([source_config, *source_opencode.rglob("*")]):
        if item.is_file():
            digest.update(str(item.relative_to(source_opencode.parent)).encode("utf-8"))
            digest.update(str(item.stat().st_mtime_ns).encode("utf-8"))
            digest.update(str(item.stat().st_size).encode("utf-8"))
    return digest.hexdigest()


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
    stamp = target_opencode / ".codefactory-catalog-fingerprint"
    fingerprint = catalog_fingerprint(source_opencode, source_config)
    if target_opencode.is_dir() and (selected / "opencode.jsonc").is_file() and stamp.exists() and stamp.read_text(encoding="utf-8") == fingerprint:
        if logs:
            log_info(logs, f"selected-folder CodeFactory catalog cache hit role={args.role} target={target_opencode}")
    else:
        copytree_replace(source_opencode, target_opencode)
        shutil.copy2(source_config, selected / "opencode.jsonc")
        stamp.write_text(fingerprint, encoding="utf-8")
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


def work_unit_metadata_from_claim(claim_info, payload=None):
    payload = payload or {}
    claim_metadata = claim_info.get("metadata") or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    result = {}
    for field in WORK_UNIT_METADATA_FIELDS:
        value = payload_metadata.get(field, claim_metadata.get(field))
        if value not in (None, "", []):
            result[field] = value
    return result


def is_work_unit_receipt_only(claim_info, payload=None):
    return work_unit_metadata_from_claim(claim_info, payload).get("work_unit_receipt_only") is True


def update_dag_work_unit_state_for_task(conn, claim_info, task_id, status, summary=""):
    metadata = claim_info.get("metadata") or {}
    work_unit = work_unit_metadata_from_claim(claim_info)
    work_unit_id = work_unit.get("unit_id") or metadata.get("work_unit_id") or metadata.get("unit_id")
    node_id = work_unit.get("node_id") or metadata.get("node_id")
    mapped_status = "done" if status == "done" else "blocked" if status == "blocked" else "failed" if status == "failed" else status
    failure_payload = {"failure_task_id": task_id, "failure_summary": summary, "failure_status": mapped_status}
    conn.execute("update work_units set status=%s, metadata=case when %s in ('blocked','failed') then metadata || %s::jsonb else metadata end, updated_at=now() where task_id=%s or work_unit_id=coalesce(%s, work_unit_id)", [mapped_status, mapped_status, json.dumps(failure_payload), task_id, work_unit_id])
    conn.execute("update dag_nodes set status=%s, dependency_state=case when %s in ('blocked','failed') then 'blocked' else dependency_state end, metadata=case when %s in ('blocked','failed') then metadata || %s::jsonb else metadata end, updated_at=now() where task_id=%s or node_id=coalesce(%s, node_id) or work_unit_id=coalesce(%s, work_unit_id)", [mapped_status, mapped_status, mapped_status, json.dumps(failure_payload), task_id, node_id, work_unit_id])
    conn.execute("update active_cohorts ac set status=case when exists (select 1 from dag_nodes n where n.dag_id=ac.dag_id and ac.node_ids ? n.node_id and n.status in ('blocked','failed')) then 'blocked' when not exists (select 1 from dag_nodes n where n.dag_id=ac.dag_id and ac.node_ids ? n.node_id and n.status not in ('done','closed','skipped')) then 'closed' else ac.status end, completed_at=case when status <> 'closed' and not exists (select 1 from dag_nodes n where n.dag_id=ac.dag_id and ac.node_ids ? n.node_id and n.status not in ('done','closed','skipped')) then now() else completed_at end, updated_at=now() where ac.run_id=%s and (ac.node_ids ? coalesce(%s, '') or (coalesce(jsonb_array_length(ac.node_ids), 0)=0 and ac.metadata->>'cohort_id'=%s))", [claim_info.get("run_id"), node_id, metadata.get("cohort_id")])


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
    return Path(args.worker_cwd) / ".agent-runtime" / "runs" / safe_name(args.run_id) / "current"


def legacy_selected_runtime_root(args):
    return Path(args.worker_cwd) / ".agent-runtime" / "current"


def selected_runtime_rel(args, rel=""):
    prefix = f".agent-runtime/runs/{safe_name(args.run_id)}/current"
    return f"{prefix}/{rel}" if rel else prefix


def run_scoped_terminal_artifact(args, template):
    return template if str(template).startswith(".agent-runtime/runs/") else selected_runtime_rel(args, template)


def legacy_to_run_scoped(args, text):
    normalized = normalize_artifact_text(text)
    prefix = ".agent-runtime/current/"
    if normalized.startswith(prefix):
        return selected_runtime_rel(args, normalized.removeprefix(prefix))
    return normalized


def runtime_equivalence_key(args, text):
    normalized = normalize_artifact_text(text)
    rel = runtime_rel_under_current(normalized)
    if rel:
        return f".agent-runtime/current/{rel}"
    return legacy_to_run_scoped(args, normalized)


def runtime_rel_under_current(text):
    normalized = normalize_artifact_text(text)
    prefix = ".agent-runtime/current/"
    if normalized.startswith(prefix):
        return normalized.removeprefix(prefix)
    marker = "/current/"
    if normalized.startswith(".agent-runtime/runs/") and marker in normalized:
        return normalized.split(marker, 1)[1]
    return None


def authoritative_artifact_ref(args, text):
    normalized = normalize_artifact_text(text)
    rel = runtime_rel_under_current(normalized)
    if not rel:
        return normalized
    run_scoped = selected_runtime_rel(args, rel)
    selected = Path(args.worker_cwd).resolve()
    run_path = selected / run_scoped
    legacy_path = legacy_selected_runtime_root(args) / rel
    if run_path.exists():
        return run_scoped
    if legacy_path.exists():
        try:
            run_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(legacy_path, run_path)
            return run_scoped
        except Exception:
            return f".agent-runtime/current/{rel}"
    return run_scoped


def authoritative_artifact_refs(args, values):
    return [authoritative_artifact_ref(args, item) for item in normalize_list(values)]


def authoritative_runtime_value(args, value):
    if isinstance(value, str):
        direct = authoritative_artifact_ref(args, value)
        if direct != normalize_artifact_text(value):
            return direct
        return re.sub(r"\.agent-runtime/current/[^\s,;\]\)}]+", lambda match: authoritative_artifact_ref(args, match.group(0)), value)
    if isinstance(value, list):
        return [authoritative_runtime_value(args, item) for item in value]
    if isinstance(value, dict):
        return {key: authoritative_runtime_value(args, item) for key, item in value.items()}
    return value


def selected_run_scoped_artifact_exists(args, path_text):
    text = normalize_artifact_text(path_text)
    rel = runtime_rel_under_current(text)
    if not rel:
        return True
    selected = Path(args.worker_cwd).resolve()
    target = (selected_runtime_root(args) / rel).resolve()
    try:
        target.relative_to(selected)
    except Exception:
        return False
    return target.exists()


def require_authoritative_runtime_artifacts(args, packet):
    required = [packet.get("terminal_artifact")]
    required.extend(normalize_list(packet.get("inputs_read")))
    required.extend(normalize_list(packet.get("artifacts_created")))
    required.extend(normalize_list(packet.get("artifacts")))
    for item in required:
        text = normalize_artifact_text(item)
        if runtime_rel_under_current(text) and not selected_run_scoped_artifact_exists(args, text):
            raise RuntimeError(f"authoritative run-scoped artifact missing after migration: {text}")


def equivalent_artifact_path(args, actual, expected):
    return runtime_equivalence_key(args, actual) == runtime_equivalence_key(args, expected)


def repair_blocker_terminal_artifact(payload):
    if not isinstance(payload, dict) or payload.get("type") != "blocker" or normalize_artifact_text(payload.get("terminal_artifact")):
        return
    candidates = normalize_list(payload.get("artifacts_created")) + normalize_list(payload.get("artifacts"))
    for item in candidates:
        candidate = normalize_artifact_text(item)
        if candidate and not candidate.startswith("worker-outbox/"):
            payload["terminal_artifact"] = candidate
            artifacts_created = normalize_list(payload.get("artifacts_created"))
            if not any(normalize_artifact_text(existing) == candidate for existing in artifacts_created):
                payload["artifacts_created"] = artifacts_created + [candidate]
            return


def resolve_declared_handoff_artifact(text, args):
    run_root = run_runtime_root(args.run_id).resolve()
    selected_root = Path(args.worker_cwd).resolve()
    normalized = normalize_artifact_text(text)
    if (
        text.strip().startswith("selected-folder:")
        or normalized.startswith((".agent-runtime/current/", ".agent-runtime/runs/", ".agent-dag/current/"))
        or normalized.startswith(SUBSTANTIVE_ARTIFACT_ROOTS)
        or any(normalized == path or normalized.startswith(path) for path in REQUIREMENT_SOURCE_PATHS)
    ):
        target = selected_root / normalized
        if normalized.startswith(".agent-runtime/current/") and not target.exists():
            run_scoped = selected_runtime_root(args) / normalized.removeprefix(".agent-runtime/current/")
            if run_scoped.exists():
                return run_scoped, selected_root
        if normalized.startswith(".agent-runtime/runs/") and not target.exists():
            rel = runtime_rel_under_current(normalized)
            legacy = legacy_selected_runtime_root(args) / rel if rel else None
            if legacy and legacy.exists():
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(legacy, target)
                    return target, selected_root
                except Exception:
                    return legacy, selected_root
        return target, selected_root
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
            [git, "-C", worker_cwd, "status", "--short", "--", ".agent-runtime/runs", ".agent-dag/current", "product", "planning", "engineering", "developer", "tests", "docs"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            creationflags=creationflags(),
            startupinfo=startupinfo(),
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
    work_unit = work_unit_metadata_from_claim(row)
    session_payload = {"task_id": args.task_id, "canonical_task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "delegate_role": args.role, "active_persona": args.role, "selected_folder": args.selected_folder, "resolved_selected_folder": args.worker_cwd, "status": "running", "claim_id": claim_id, "worker_id": args.worker_id, "session_id": session_id, "attempt": row["attempt"], "heartbeat_owner": "worker_supervisor_python", "source_of_truth": "postgres", "work_unit": work_unit}
    selected_outbox_rel = selected_runtime_rel(args, f"worker-outbox/{stem}.json")
    stop_condition = "worker_outbox_result_or_blocker_receipt_only" if is_work_unit_receipt_only(row) else "worker_outbox_handoff_result_or_blocker"
    startup_payload = {"task_id": args.task_id, "run_id": row["run_id"], "role": args.role, "delegate_role": args.role, "active_persona": args.role, "persona_matches_role": True, "launch_agent_arg": "build", "launch_contract": "build runner wrapper with delegate_role carrying the CodeFactory role", "status": "started", "selected_run_runtime_root": selected_runtime_rel(args), "worker_outbox_path": selected_outbox_rel, "stop_condition": stop_condition, "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "work_unit": work_unit}
    session_path = runtime / "sessions" / stem / f"{args.role}.json"
    startup_path = runtime / "sessions" / stem / f"{args.role}.startup.json"
    selected_session_path = selected_runtime_root(args) / "sessions" / stem / f"{args.role}.json"
    selected_startup_path = selected_runtime_root(args) / "sessions" / stem / f"{args.role}.startup.json"
    write_json(session_path, session_payload)
    write_json(startup_path, startup_payload)
    write_json(selected_session_path, session_payload)
    write_json(selected_startup_path, startup_payload)
    with open(args.prompt_file, "a", encoding="utf-8") as handle:
        handle.write(f"\nworker_runtime_context:\nsession_id: {session_id}\nworker_id: {args.worker_id}\nselected_run_runtime_root: {selected_runtime_rel(args)}\nworker_outbox_path: {selected_outbox_rel}\nwork_unit_metadata: {json.dumps(work_unit)}\ncontext_packet_path: {work_unit.get('context_packet_path') or '<none>'}\nworker_mode: {work_unit.get('worker_mode') or '<default-role-worker>'}\nRun-scoped selected runtime: write all new lifecycle artifacts only under selected_run_runtime_root. .agent-runtime/current is read-only legacy fallback and must not appear in worker-outbox write/lifecycle fields; legacy read evidence must be explicitly prefixed legacy-read:evidence:.\nArtifact-first rule: write the startup receipt before analysis; write the worker-outbox handoff/result/blocker before exit.\nSupervisor owns heartbeat, lease extension, progress detection, and PostgreSQL mutation. Do not call heartbeat tools.\n")
    conn.commit()
    return dict(row), claim_id, session_id


def heartbeat(conn, args, claim_id, session_id, runtime: Path, child_pid=None):
    conn.execute("update tasks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval, updated_at=now() where task_id=%s and claim_id=%s", [str(LEASE_SECONDS), args.task_id, claim_id])
    conn.execute("update task_attempts set heartbeat_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
    conn.execute("update task_locks set heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval where task_id=%s and claim_id=%s and status='active'", [str(LEASE_SECONDS), args.task_id, claim_id])
    safe_worker = safe_artifact_stem(args.worker_id)
    claim_row = conn.execute("select metadata from tasks where task_id=%s limit 1", [args.task_id]).fetchone() or {}
    metadata = {"heartbeat_owner": "worker_supervisor_python", "supervisor_pid": os.getpid(), "child_pid": child_pid, "resolved_selected_folder": args.worker_cwd, "runtime_root": str(runtime), "selected_run_runtime_root": selected_runtime_rel(args), "prompt_file": str(Path(args.prompt_file).resolve()), "stdout_log": f"scheduler/logs/{safe_worker}.stdout.log", "stderr_log": f"scheduler/logs/{safe_worker}.stderr.log", "chat_log": f"scheduler/logs/{safe_worker}.chat.log", "worker_outbox_path": selected_runtime_rel(args, f"worker-outbox/{safe_artifact_stem(args.task_id)}.json"), "work_unit": work_unit_metadata_from_claim(claim_row)}
    conn.execute("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, pid, command, status, heartbeat_at, metadata) values (%s,%s,%s,%s,%s,%s,%s::jsonb,'running',now(),%s::jsonb) on conflict (worker_id) do update set heartbeat_at=now(), pid=excluded.pid, status='running', metadata=excluded.metadata", [args.worker_id, args.run_id, args.task_id, args.role, args.selected_folder or args.worker_cwd, child_pid or os.getpid(), json.dumps(split_launcher(args)), json.dumps(metadata)])
    conn.commit()


def record_output_progress(conn, args, claim_id, output_size):
    progress = json.dumps({"last_output_size": output_size})
    conn.execute("update task_attempts set last_progress_at=now(), bounded_logs=%s where task_id=%s and claim_id=%s", [progress, args.task_id, claim_id])
    conn.execute("update tasks set updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{last_progress_at}', to_jsonb(now()::text), true) where task_id=%s and claim_id=%s", [args.task_id, claim_id])
    conn.commit()


def read_outbox(runtime: Path, task_id, worker_cwd=None, run_id=None):
    file = runtime / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json"
    if file.exists():
        payload = json.loads(file.read_text(encoding="utf-8"))
        wrapped = payload.get("payload") if isinstance(payload, dict) else None
        return wrapped if isinstance(wrapped, dict) and wrapped.get("type") else payload, file
    if worker_cwd:
        for mirror in [
            Path(worker_cwd) / ".agent-runtime" / "runs" / safe_name(run_id) / "current" / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json",
        ]:
            if not mirror.exists():
                continue
            file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(mirror, file)
            payload = json.loads(file.read_text(encoding="utf-8"))
            wrapped = payload.get("payload") if isinstance(payload, dict) else None
            return wrapped if isinstance(wrapped, dict) and wrapped.get("type") else payload, file
        legacy = Path(worker_cwd) / ".agent-runtime" / "current" / "worker-outbox" / f"{safe_artifact_stem(task_id)}.json"
        if legacy.exists():
            file.parent.mkdir(parents=True, exist_ok=True)
            payload = json.loads(legacy.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                payload["__legacy_worker_outbox_path"] = f"legacy-read:evidence:.agent-runtime/current/worker-outbox/{safe_artifact_stem(task_id)}.json"
            write_json(file, payload)
            return payload, file
    return None, file


def clear_stale_outbox(runtime: Path, task_id, worker_cwd=None):
    stem = safe_artifact_stem(task_id)
    paths = [runtime / "worker-outbox" / f"{stem}.json"]
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except TypeError:
            if path.exists():
                path.unlink()


def normalize_list(value):
    return value if isinstance(value, list) else []


SUPPORTED_FANIN_POLICIES = {"all_required_pass_optional_high_severity_blocks", "all_required_pass", "manual_fanin_required"}
DEFAULT_FANIN_POLICY = "all_required_pass_optional_high_severity_blocks"


def normalize_fanin_policy(value):
    policy = str(value or DEFAULT_FANIN_POLICY).strip().lower().replace("-", "_")
    aliases = {
        "all_required": "all_required_pass",
        "required_only": "all_required_pass",
        "manual": "manual_fanin_required",
        "manual_required": "manual_fanin_required",
        "all_required_pass_optional_blocks": "all_required_pass_optional_high_severity_blocks",
    }
    policy = aliases.get(policy, policy)
    if policy not in SUPPORTED_FANIN_POLICIES:
        raise RuntimeError(f"unsupported fanin_policy: {value}")
    return policy


def json_value(value, fallback=None):
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return fallback
    return fallback


def has_high_severity_finding(findings):
    for finding in findings or []:
        if isinstance(finding, dict) and str(finding.get("severity") or "").lower() in {"critical", "high", "blocker"}:
            return True
    return False


def normalize_verifier_verdict(value):
    raw = str(value or "pass").lower()
    if raw in {"done", "approved", "passed", "pass"}:
        return "pass"
    if raw in {"blocked", "cancelled"}:
        return "blocked"
    if raw in {"review", "changes_required", "rejected", "failed", "fail"}:
        return "changes_required"
    return raw


def defect_findings_from_receipts(receipts):
    defects = []
    for receipt in receipts:
        verdict = normalize_verifier_verdict(receipt.get("verdict"))
        findings = json_value(receipt.get("findings"), []) or []
        if verdict in {"blocked", "changes_required", "failed", "fail"} and not findings:
            defects.append({"role": receipt.get("role"), "receipt_id": receipt.get("receipt_id"), "severity": "medium", "summary": f"{receipt.get('role')} verifier returned {verdict}"})
        for finding in findings:
            if isinstance(finding, dict):
                defects.append({"role": receipt.get("role"), "receipt_id": receipt.get("receipt_id"), **finding})
            else:
                defects.append({"role": receipt.get("role"), "receipt_id": receipt.get("receipt_id"), "severity": "medium", "summary": str(finding)})
    return defects


def write_verification_defect_packet(conn, cohort, fanin_id, defects):
    if not defects:
        return None
    metadata = json_value(cohort.get("metadata"), {}) or {}
    packet_id = f"defects-{fanin_id}"
    packet_metadata = {"source_fanin": fanin_id, "source_task_id": cohort["source_task_id"], "cohort_id": cohort["cohort_id"], "fix_scope": "developer", "validation_required": json_value(cohort.get("required_verifiers"), []) or []}
    row = conn.execute("insert into merged_defect_packets(packet_id, run_id, dag_id, source_rollup_id, status, defects, target_role, metadata) values (%s,%s,%s,%s,'open',%s::jsonb,'developer',%s::jsonb) on conflict (packet_id) do update set defects=excluded.defects, status='open', target_role='developer', metadata=merged_defect_packets.metadata || excluded.metadata returning *", [packet_id, cohort["run_id"], metadata.get("dag_id"), fanin_id, json.dumps(defects), json.dumps(packet_metadata)]).fetchone()
    return dict(row)


def auto_fanin_verification_cohort(conn, cohort_id):
    cohort = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
    if not cohort:
        return None
    receipts = conn.execute("select * from verifier_receipts where cohort_id=%s", [cohort_id]).fetchall()
    required = json_value(cohort.get("required_verifiers"), []) or []
    optional = json_value(cohort.get("optional_verifiers"), []) or json_value(cohort.get("conditional_verifiers"), []) or []
    receipt_roles = {row["role"] for row in receipts}
    missing = [role for role in required if role not in receipt_roles]
    if missing:
        return None
    required_receipts = [row for row in receipts if row["role"] in required]
    optional_receipts = [row for row in receipts if row["role"] in optional]
    required_verdicts = [normalize_verifier_verdict(row["verdict"]) for row in required_receipts]
    fanin_policy = normalize_fanin_policy(cohort.get("fanin_policy"))
    if fanin_policy == "manual_fanin_required":
        return None
    optional_high_blockers = [] if fanin_policy == "all_required_pass" else [row for row in optional_receipts if normalize_verifier_verdict(row["verdict"]) == "blocked" or has_high_severity_finding(json_value(row.get("findings"), []) or [])]
    verdict = "blocked" if any(v == "blocked" for v in required_verdicts) or optional_high_blockers else "changes_required" if any(v in {"changes_required", "failed", "fail"} for v in required_verdicts) else "pass"
    fanin_id = f"fanin-{cohort_id}"
    defects = defect_findings_from_receipts([row for row in receipts if row["verdict"] != "pass"] + optional_high_blockers)
    defect_packet = write_verification_defect_packet(conn, cohort, fanin_id, defects) if defects else None
    metadata = {"auto_fanin": True, "source": "worker_supervisor_python", "fanin_policy": fanin_policy, "source_task_transition_ready": verdict == "pass", "defect_packet_id": defect_packet.get("packet_id") if defect_packet else None}
    blocking_findings = {"missing_required_verifiers": missing, "optional_high_severity_blockers": [row["receipt_id"] for row in optional_high_blockers]}
    fanin = conn.execute("insert into verification_fanin_receipts(fanin_id, cohort_id, run_id, source_task_id, verdict, verifier_receipts, blocking_findings, merged_fix_packet, metadata) values (%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s,%s::jsonb) on conflict (fanin_id) do update set verdict=excluded.verdict, verifier_receipts=excluded.verifier_receipts, blocking_findings=excluded.blocking_findings, merged_fix_packet=excluded.merged_fix_packet, metadata=verification_fanin_receipts.metadata || excluded.metadata returning *", [fanin_id, cohort_id, cohort["run_id"], cohort["source_task_id"], verdict, json.dumps([row["receipt_id"] for row in receipts]), json.dumps(blocking_findings), defect_packet.get("packet_id") if defect_packet else None, json.dumps(metadata)]).fetchone()
    conn.execute("update verification_cohorts set status=%s, updated_at=now() where cohort_id=%s", [verdict, cohort_id])
    return {**dict(fanin), "defect_packet": defect_packet}


def record_verifier_receipt_from_worker_output(conn, args, claim_info, payload, artifacts):
    metadata = claim_info.get("metadata") or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    cohort_id = payload.get("cohort_id") or payload_metadata.get("verification_cohort_id") or payload_metadata.get("cohort_id") or metadata.get("verification_cohort_id") or metadata.get("cohort_id")
    if not cohort_id:
        return None
    cohort = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
    if not cohort:
        return None
    role = payload.get("role") or args.role
    allowed_roles = set((json_value(cohort.get("required_verifiers"), []) or []) + (json_value(cohort.get("optional_verifiers"), []) or []) + (json_value(cohort.get("conditional_verifiers"), []) or []))
    if allowed_roles and role not in allowed_roles:
        return None
    verdict = normalize_verifier_verdict(payload.get("verdict") or payload.get("status") or "pass")
    receipt_id = payload.get("receipt_id") or f"receipt-{cohort_id}-{role}"
    evidence = normalize_list(payload.get("evidence")) + normalize_list(payload.get("artifacts")) + artifacts[:1]
    findings = normalize_list(payload.get("findings"))
    receipt = conn.execute("insert into verifier_receipts(receipt_id, cohort_id, run_id, task_id, role, verdict, evidence, findings, metadata) values (%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s::jsonb) on conflict (cohort_id, role) do update set receipt_id=excluded.receipt_id, task_id=excluded.task_id, verdict=excluded.verdict, evidence=excluded.evidence, findings=excluded.findings, metadata=verifier_receipts.metadata || excluded.metadata returning *", [receipt_id, cohort_id, claim_info["run_id"], args.task_id, role, verdict, json.dumps(evidence), json.dumps(findings), json.dumps({"source": "worker_supervisor_python", "worker_outbox": artifacts[0] if artifacts else None, **payload_metadata})]).fetchone()
    fanin = auto_fanin_verification_cohort(conn, cohort_id)
    return {"receipt_id": receipt["receipt_id"], "cohort_id": cohort_id, "auto_fanin": dict(fanin) if fanin else None}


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
        return run_scoped_terminal_artifact(args, template)
    pii_id = extract_active_pii_id(claim_info, payload)
    if not pii_id:
        raise RuntimeError(f"cannot determine active PII id for canonical terminal artifact for {args.role}")
    return run_scoped_terminal_artifact(args, template.format(pii_id=pii_id))


def payload_values_for_legacy_write_check(value, path=""):
    if isinstance(value, dict):
        for key, item in value.items():
            yield from payload_values_for_legacy_write_check(item, f"{path}.{key}" if path else str(key))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from payload_values_for_legacy_write_check(item, f"{path}[{index}]")
    elif isinstance(value, str):
        yield path, value


def require_no_legacy_worker_outbox_write_fields(payload):
    strict_keys = {"terminal_artifact", "artifacts", "artifacts_created", "required_action", "read_scope", "edit_scope", "handoff_packet_path", "runtime_handoff_packet_path"}
    evidence_keys = {"inputs_read", "source_citations"}
    for path, value in payload_values_for_legacy_write_check(payload):
        if ".agent-runtime/current" not in value:
            continue
        key = path.split(".")[-1].split("[")[0]
        if key in strict_keys:
            raise RuntimeError(f"run-scoped worker-outbox field {path} must not contain legacy .agent-runtime/current path")
        if key in evidence_keys and not value.strip().startswith("legacy-read:evidence:"):
            raise RuntimeError(f"legacy .agent-runtime/current evidence in {path} must be explicitly prefixed legacy-read:evidence:")


def require_canonical_terminal_artifact(payload, args, claim_info):
    if is_work_unit_receipt_only(claim_info, payload):
        return
    expected = canonical_terminal_artifact(args, claim_info, payload)
    if not expected:
        return
    terminal_artifact = normalize_artifact_text(payload.get("terminal_artifact"))
    if not equivalent_artifact_path(args, terminal_artifact, expected):
        raise RuntimeError(f"terminal_artifact must be canonical for {args.role}: expected {expected}, got {terminal_artifact or '<missing>'}")
    artifacts_created = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts_created"))]
    artifacts = [normalize_artifact_text(item) for item in normalize_list(payload.get("artifacts"))]
    if not any(equivalent_artifact_path(args, item, expected) for item in artifacts_created):
        raise RuntimeError(f"artifacts_created must include canonical terminal artifact: {expected}")
    if not any(equivalent_artifact_path(args, item, expected) for item in artifacts):
        raise RuntimeError(f"handoff artifacts must include canonical terminal artifact: {expected}")


def selected_artifact_exists(path_text, args):
    text = normalize_artifact_text(path_text)
    if not text:
        return False
    selected = Path(args.worker_cwd).resolve()
    candidates = [selected / text]
    rel = runtime_rel_under_current(text)
    if rel:
        candidates.insert(0, selected_runtime_root(args) / rel)
        candidates.append(legacy_selected_runtime_root(args) / rel)
    for candidate in candidates:
        target = candidate.resolve()
        try:
            target.relative_to(selected)
        except Exception:
            continue
        if target.exists():
            return True
    return False


def selected_source_exists(path_text, args):
    text = normalize_artifact_text(path_text)
    if not text or text.startswith("legacy-read:evidence:"):
        return False
    text = text.split(":", 1)[0]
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
    selected_packet_rel = selected_runtime_rel(args, packet_rel)
    run_packet = run_runtime_root(args.run_id) / packet_rel
    selected_packet = selected_runtime_root(args) / packet_rel
    terminal_artifact = authoritative_artifact_ref(args, payload.get("terminal_artifact"))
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
        "selected_folder_worker_outbox": selected_runtime_rel(args, f"worker-outbox/{safe_artifact_stem(args.task_id)}.json"),
        "terminal_artifact": terminal_artifact,
        "artifacts": authoritative_artifact_refs(args, artifacts),
        "artifacts_created": authoritative_artifact_refs(args, payload.get("artifacts_created")),
        "inputs_read": authoritative_artifact_refs(args, payload.get("inputs_read")),
        "source_citations": authoritative_artifact_refs(args, payload.get("source_citations")),
        "role_decisions": normalize_list(payload.get("role_decisions")),
        "acceptance_criteria": normalize_list(payload.get("acceptance_criteria")),
        "read_scope": authoritative_runtime_value(args, normalize_list(payload.get("read_scope"))),
        "edit_scope": authoritative_runtime_value(args, normalize_list(payload.get("edit_scope"))),
        "execute_scope": normalize_list(payload.get("execute_scope")),
        "required_action": authoritative_runtime_value(args, payload.get("required_action") or payload.get("summary") or "Continue valid CodeFactory handoff."),
        "pickup_instructions": "Read this handoff packet first, then read terminal_artifact before doing role work.",
    }
    if isinstance(payload.get("metadata"), dict):
        packet["metadata"] = authoritative_runtime_value(args, payload.get("metadata"))
    work_unit = work_unit_metadata_from_claim(claim_info, payload)
    if work_unit:
        packet.setdefault("metadata", {})
        packet["metadata"].update(authoritative_runtime_value(args, work_unit))
    for key in ("source_citations", "inputs_read", "terminal_artifact"):
        packet[key] = authoritative_runtime_value(args, packet.get(key))
    require_authoritative_runtime_artifacts(args, packet)
    write_json(run_packet, packet)
    write_json(selected_packet, packet)
    return handoff_id, packet_rel, selected_packet_rel, packet


def validate_substantive_outbox(payload, args, claim_info, file: Path):
    payload_role = payload.get("role") or (payload.get("metadata") or {}).get("role")
    if payload_role and payload_role != args.role:
        raise RuntimeError(f"worker-outbox role mismatch: expected {args.role}, got {payload_role}")
    if not is_substantive_role(claim_info, args.role):
        return
    require_no_legacy_worker_outbox_write_fields(payload)
    metadata = claim_info.get("metadata") or {}
    if is_work_unit_receipt_only(claim_info, payload) and payload.get("type") == "handoff":
        raise RuntimeError("receipt-only work-unit must use type=result or type=blocker; downstream handoff is not allowed")
    if metadata.get("route_only") is True or payload.get("route_only") is True or (payload.get("metadata") or {}).get("route_only") is True:
        raise RuntimeError("route_only is allowed only for initial visioner -> primary-planner intake routing")
    payload_metadata = payload.get("metadata") or {}
    if (
        payload.get("type") == "blocker"
        and (payload_metadata.get("generated_by") == "worker_supervisor_python" or payload.get("created_by") == "worker_supervisor_python")
        and payload.get("failure_class")
        and payload.get("no_approval_synthesized") is True
    ):
        return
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
    if not any(equivalent_artifact_path(args, item, terminal_artifact) for item in artifacts_created):
        if not (transport_recovery_only and any(equivalent_artifact_path(args, item, terminal_artifact) for item in artifacts)):
            raise RuntimeError("terminal_artifact must be listed in artifacts_created")
    substantive_artifacts = artifacts_created + (artifacts if transport_recovery_only else [])
    if all(item == outbox_rel or item.startswith("worker-outbox/") for item in substantive_artifacts):
        raise RuntimeError("artifacts_created must include a substantive role artifact outside worker-outbox")
    if not is_work_unit_receipt_only(claim_info, payload) and not any(item.startswith(SUBSTANTIVE_ARTIFACT_ROOTS) for item in substantive_artifacts):
        raise RuntimeError("artifacts_created must include a role-owned planning/product/engineering/developer/test artifact")
    require_canonical_terminal_artifact(payload, args, claim_info)
    if not selected_artifact_exists(terminal_artifact, args):
        raise RuntimeError(f"terminal_artifact does not exist in selected folder: {terminal_artifact}")
    if args.role in {"primary-planner", "principal-product-owner", "principal-planner", "principal-engineer", "product-owner", "staff-engineer", "developer"} and not transport_recovery_only:
        source_evidence = inputs_read + citations
        raw_payload_text = json.dumps(payload).lower()
        requirement_index_available = selected_artifact_exists(selected_runtime_rel(args, "intake/requirement-source-index.md"), args) or selected_artifact_exists(".agent-runtime/current/intake/requirement-source-index.md", args)
        if not any(
            item == selected_runtime_rel(args, "intake/requirement-source-index.md")
            or item.startswith(selected_runtime_rel(args, "intake/requirement-source-index.md:"))
            or item == "legacy-read:evidence:.agent-runtime/current/intake/requirement-source-index.md"
            or item.startswith("legacy-read:evidence:.agent-runtime/current/intake/requirement-source-index.md:")
            or item.endswith("requirement-source-index.md")
            or "requirement-source-index.md:" in item
            for item in source_evidence
        ) and "requirement-source-index.md" not in raw_payload_text and requirement_index_available:
            raise RuntimeError("substantive role output must cite the requirement-source index")
        existing_requirement_sources = [path for path in REQUIREMENT_SOURCE_PATHS if selected_source_exists(path, args)]
        if existing_requirement_sources and not any(item.startswith(tuple(existing_requirement_sources)) or any(path in item for path in existing_requirement_sources) for item in source_evidence):
            raise RuntimeError("substantive role output must cite actual requirement or project source files")
    validate_role_specific_substance(payload, args, claim_info)


def selected_artifact_text(path_text, args):
    text = normalize_artifact_text(path_text)
    if not text:
        return ""
    selected = Path(args.worker_cwd).resolve()
    candidates = [selected / text]
    rel = runtime_rel_under_current(text)
    if rel:
        candidates.insert(0, selected_runtime_root(args) / rel)
        candidates.append(legacy_selected_runtime_root(args) / rel)
    for candidate in candidates:
        target = candidate.resolve()
        try:
            target.relative_to(selected)
        except Exception:
            continue
        if target.exists() and target.is_file():
            return target.read_text(encoding="utf-8", errors="replace")
    return ""


def validate_role_specific_substance(payload, args, claim_info):
    terminal_text = selected_artifact_text(payload.get("terminal_artifact"), args).lower()
    evidence_text = f"{json.dumps(payload).lower()}\n{terminal_text}"
    if args.role == "principal-product-owner" and payload.get("type") == "handoff":
        required = ["requirement", "acceptance", "scope"]
        if not all(item in evidence_text for item in required):
            raise RuntimeError("principal-product-owner handoff must contain requirement enrichment, acceptance criteria, and scope evidence")
    if args.role == "principal-planner" and payload.get("type") == "handoff":
        pii_id = extract_active_pii_id(claim_info, payload) or "pii-01"
        required_pii_tokens = {pii_id, pii_id.replace("-", "_"), pii_id.replace("-", " ")}
        if not any(item in evidence_text for item in required_pii_tokens):
            raise RuntimeError(f"principal-planner handoff must contain {pii_id.upper()} slice and dependency planning evidence")
        for item in ["slice", "dependency"]:
            if item not in evidence_text:
                raise RuntimeError(f"principal-planner handoff must contain {pii_id.upper()} slice and dependency planning evidence")
    if args.role == "staff-engineer" and payload.get("type") == "handoff":
        if "developer" in str(payload.get("next_role", "")).lower():
            normalized_risk_route = normalize_developer_risk_route(payload)
            payload["risk_route"] = normalized_risk_route
            payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            payload_metadata["risk_route"] = normalized_risk_route
            payload_metadata["required_verifiers"] = normalized_risk_route["required_verifiers"]
            payload_metadata["conditional_verifiers"] = normalized_risk_route["conditional_verifiers"]
            payload["metadata"] = payload_metadata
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
    if args.role == "developer" and payload.get("type") == "blocker":
        if not normalize_list(payload.get("validation")):
            raise RuntimeError("developer blocker missing validation evidence or exact reason validation could not run")


def infer_unambiguous_next_role(args, claim_info):
    stage = claim_info.get("next_workflow_stage") or claim_info.get("workflow_stage")
    return UNAMBIGUOUS_NEXT_ROLE_BY_ROLE_STAGE.get((args.role, stage))


def dedupe_strings(values):
    result = []
    for value in values or []:
        text = str(value or "").strip()
        if text and text not in result:
            result.append(text)
    return result


def normalize_developer_risk_route(payload):
    risk_route = payload.get("risk_route") or (payload.get("metadata") or {}).get("risk_route")
    if not isinstance(risk_route, dict):
        raise RuntimeError("staff-engineer developer handoff missing risk_route")
    for field in ("risk_class", "change_type", "blast_radius", "rollback_required"):
        if risk_route.get(field) in (None, "", []):
            raise RuntimeError(f"staff-engineer developer handoff risk_route missing {field}")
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
    return {**risk_route, "required_verifiers": required, "conditional_verifiers": conditional, "optional_verifiers": dedupe_strings(risk_route.get("optional_verifiers") or conditional)}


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
    payload_dict = payload if isinstance(payload, dict) else {}
    payload_failure_class = payload_dict.get("failure_class") if payload_dict.get("type") == "blocker" else None
    payload_failure_subclass = payload_dict.get("failure_subclass") if payload_dict.get("type") == "blocker" else None
    payload_summary = payload_dict.get("summary") if payload_dict.get("type") == "blocker" else None
    failure_class = payload_failure_class or "invalid_handoff_artifact"
    failure_subclass = payload_failure_subclass or "missing_substantive_artifact"
    summary = f"worker-outbox rejected before enqueue: {reason}"
    if payload_summary:
        summary = f"{summary}; original blocker summary: {payload_summary}"
    blocker_payload = {
        "type": "blocker",
        "status": "blocked",
        "failure_class": failure_class,
        "failure_subclass": failure_subclass,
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
        "recommended_strategy": "repair deterministic worker-outbox JSON contract; do not retry this same outbox as transient",
        "no_approval_synthesized": True,
        "artifacts": artifacts[1:],
        "artifacts_created": [blocker_rel],
        "terminal_artifact": blocker_rel,
        "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}",
        "rejected_payload_type": payload_dict.get("type"),
        "schema_rejection_reason": reason,
        "deterministic_invalid_outbox": True,
        "original_blocker_cause": {"failure_class": payload_failure_class, "failure_subclass": payload_failure_subclass, "summary": payload_summary} if payload_summary or payload_failure_class or payload_failure_subclass else None,
        "created_by": "worker_supervisor_python",
    }
    if is_principal_review_without_verdict(claim_info, args.role):
        blocker_payload["verdict"] = "blocked"
    write_json(outbox_path, blocker_payload)
    write_json(selected_outbox_path, blocker_payload)
    write_json(blocker_path, blocker_payload)
    write_json(selected_blocker_path, blocker_payload)
    conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, bounded_logs, recommended_strategy, artifacts) values (%s,%s,%s,%s,%s,%s,now(),%s,%s,%s::jsonb) on conflict do nothing", [f"failure-{args.task_id}-{int(time.time()*1000)}", claim_info["run_id"], args.task_id, claim_info.get("attempt") or 0, failure_class, summary, summary, blocker_payload["recommended_strategy"], json.dumps(artifacts)])
    blocked_context = {"failure_class": failure_class, "failure_subclass": failure_subclass, "workflow_stage": claim_info.get("workflow_stage"), "next_workflow_stage": claim_info.get("next_workflow_stage"), "summary": summary, "required_next_owner": "runtime-maintainer", "terminal_artifact": blocker_rel, "selected_folder_terminal_artifact": f"selected-folder:{selected_blocker_rel}", "no_approval_synthesized": True, "deterministic_invalid_outbox": True, "schema_rejection_reason": reason, "original_blocker_cause": blocker_payload["original_blocker_cause"]}
    conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, max_retries=least(max_retries, attempt), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(blocked_context), args.task_id, claim_id])
    update_dag_work_unit_state_for_task(conn, claim_info, args.task_id, "blocked", summary)
    conn.execute("update task_attempts set status='blocked', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), summary, args.task_id, claim_id])
    conn.execute("update worker_processes set status='invalid_outbox_rejected', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || %s::jsonb where worker_id=%s", [json.dumps({"fallback_outbox": artifacts[0], "selected_folder_fallback_outbox": artifacts[1], "selected_folder_log": artifacts[4]}), args.worker_id])
    conn.execute("update handoffs set lifecycle_status='failed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_rejected',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"status": "blocked", "summary": summary, "failure_class": failure_class, "failure_subclass": failure_subclass, "deterministic_invalid_outbox": True, "artifacts": artifacts})])
    conn.commit()
    return True


def fallback_child_task_id(run_id, next_role, parent_task_id=None, workflow_stage=None, next_workflow_stage=None, terminal_artifact=None):
    role = safe_name(next_role, "role")
    basis = f"{run_id}:{parent_task_id or ''}:{role}:{workflow_stage or ''}:{next_workflow_stage or ''}:{terminal_artifact or ''}"
    digest = hashlib.sha256(basis.encode("utf-8")).hexdigest()[:12]
    return safe_artifact_stem(f"{run_id}-{role}-{digest}")


def route_child_task_id(parent_task_id, next_role, run_id, workflow_stage=None, next_workflow_stage=None, terminal_artifact=None):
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
    return fallback_child_task_id(run_id, next_role, parent_task_id, workflow_stage, next_workflow_stage, terminal_artifact)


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
    pii_id = extract_active_pii_id(claim_info) or "pii-01"
    payload = {
        "role": args.role,
        "type": "handoff",
        "verdict": "approved",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"], "principal_technical_review", "developer_ready_story", review_rel),
        "run_id": args.run_id,
        "parent_task_id": args.task_id,
        "next_role": next_role,
        "workflow_stage": "principal_technical_review",
        "next_workflow_stage": "developer_ready_story",
        "team_id": "wcpe",
        "spawn_required": True,
        "summary": f"spawn_required: true. Principal review artifact has exact approved verdict; supervisor generated transport outbox after missing worker-outbox. Source: {summary}",
        "required_action": f"spawn_required: true. Read the approved principal review and produce the {pii_id.upper()} Staff Engineer developer-ready packet for the PII-specific scope only.",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")) or [
            f"Given the Principal Engineer approved {pii_id.upper()} LLD, when Staff Engineer resumes, then a developer-ready packet is produced for {pii_id.upper()} only.",
            "Given upstream evidence exists, when the packet defines edit scope, then implementation is bounded to the PII-specific developer scope.",
        ],
        "read_scope": [
            review_rel,
            selected_runtime_rel(args, f"engineering/{pii_id}-team-lld.md"),
            selected_runtime_rel(args, f"product/{pii_id}-story-context.md"),
            selected_runtime_rel(args, f"engineering/{pii_id}-team-scope-design.md"),
            selected_runtime_rel(args, f"planning/{pii_id}-active-slice-plan.md"),
        ],
        "edit_scope": [
            selected_runtime_rel(args, "engineering/"),
            selected_runtime_rel(args, "sessions/"),
            selected_runtime_rel(args, "worker-outbox/"),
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
        f"selected-folder:{selected_runtime_rel(args, f'worker-outbox/{stem}.json')}",
        f"selected-folder:{selected_runtime_rel(args, selected_runtime_relative(selected_log_path, args))}",
    ]
    if terminal_artifact:
        artifacts.append(terminal_artifact)
    payload = {
        "type": "handoff",
        "task_id": route_child_task_id(args.task_id, next_role, claim_info["run_id"], "delegated_to_primary_planner", "requirement_enrichment", terminal_artifact),
        "next_role": next_role,
        "workflow_stage": "delegated_to_primary_planner",
        "next_workflow_stage": "requirement_enrichment",
        "summary": f"Deterministic primary-planner route-only handoff for {args.task_id}; delegated to principal-product-owner.",
        "required_action": f"spawn_required: true. Enrich the preserved intake into bounded product requirements, assumptions, risks, and acceptance criteria for PII planning. Source task action: {source_action}",
        "acceptance_criteria": normalize_list(claim_info.get("acceptance_criteria")),
        "read_scope": normalize_list(claim_info.get("read_scope")) or ["."],
        "edit_scope": normalize_list(claim_info.get("edit_scope")) or [f"{selected_runtime_rel(args)}/**", ".agent-dag/current/**", "docs/**"],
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


def verifier_units_for_role(plan, role):
    units = []
    if not isinstance(plan, dict):
        return units
    for key in ("review_units", "test_units", "ui_units", "integration_units", "database_units", "security_units", "release_units"):
        for unit in plan.get(key) or []:
            if isinstance(unit, dict) and unit.get("role") == role:
                units.append(unit)
    return units


def verifier_roles_from_plan(plan):
    roles = []
    if not isinstance(plan, dict):
        return roles
    for key in ("required_verifiers", "verifiers"):
        roles.extend(dedupe_strings(plan.get(key)))
    for key in ("review_units", "test_units", "ui_units", "integration_units", "database_units", "security_units", "release_units"):
        for unit in plan.get(key) or []:
            if isinstance(unit, dict):
                roles.extend(dedupe_strings([unit.get("role")]))
            elif isinstance(unit, str):
                roles.extend(dedupe_strings([unit]))
    return dedupe_strings(roles)


def developer_verification_plan_from_claim(claim_info, payload):
    metadata = claim_info.get("metadata") or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    plan = payload_metadata.get("verification_plan") or payload_metadata.get("verification") or payload_metadata.get("verificationPlan") or metadata.get("verification_plan") or metadata.get("verification") or metadata.get("verificationPlan")
    return plan if isinstance(plan, dict) else None


def require_developer_verification_plan(args, claim_info, payload, status):
    if args.role == "developer" and status == "done" and not developer_verification_plan_from_claim(claim_info, payload):
        raise RuntimeError("developer completion requires verification_plan before implementation can advance to verification or closed")


def require_developer_handoff_verification_plan(args, claim_info, payload, next_role):
    if args.role == "developer" and payload.get("type") == "handoff" and next_role in {"staff-engineer", "code-reviewer", "tester", "ui-tester"} and not developer_verification_plan_from_claim(claim_info, payload):
        raise RuntimeError("developer handoff to staff-engineer requires verification_plan before implementation can advance")


def should_fanout_developer_verification(args, payload, status=None):
    if args.role != "developer":
        return False
    if payload.get("type") == "handoff":
        return payload.get("next_role") in {"staff-engineer", "code-reviewer", "tester", "ui-tester"}
    return (status or payload.get("status") or "done") == "done"


def fanout_verification_from_worker_completion(conn, args, claim_info, payload):
    if args.role != "developer":
        return None
    status = payload.get("status") or "done"
    if status != "done":
        return None
    plan = developer_verification_plan_from_claim(claim_info, payload)
    if not plan:
        return None
    metadata = claim_info.get("metadata") or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    merged_metadata = {**metadata, **payload_metadata}
    run_id = plan.get("run_id") or merged_metadata.get("run_id") or claim_info.get("run_id")
    slice_id = plan.get("slice_id") or merged_metadata.get("slice_id") or merged_metadata.get("slice") or args.task_id
    cohort_id = plan.get("cohort_id") or merged_metadata.get("verification_cohort_id") or merged_metadata.get("cohort_id") or f"verify-{run_id}-{slice_id}"
    required = dedupe_strings(plan.get("required_verifiers") or merged_metadata.get("required_verifiers") or verifier_roles_from_plan(plan))
    optional = dedupe_strings(plan.get("optional_verifiers") or plan.get("conditional_verifiers") or merged_metadata.get("conditional_verifiers"))
    if not run_id or not cohort_id or not required:
        raise RuntimeError("developer verification_plan must include run_id/cohort_id context and at least one verifier role")
    existing = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
    if existing and json_value(existing.get("fanout_task_ids"), []):
        return {"cohort_id": cohort_id, "fanout_task_ids": json_value(existing.get("fanout_task_ids"), []) or [], "already_fanned_out": True}
    cohort_metadata = {"slice_id": slice_id, "source": "developer_completion", "verification_plan": plan, **{key: value for key, value in merged_metadata.items() if key in {"dag_id", "pii_id", "work_unit_id"}}}
    fanin_policy = normalize_fanin_policy(plan.get("fanin_policy") or merged_metadata.get("fanin_policy"))
    conn.execute("insert into verification_cohorts(cohort_id, run_id, source_task_id, status, required_verifiers, optional_verifiers, conditional_verifiers, fanin_policy, metadata) values (%s,%s,%s,'pending',%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb) on conflict (cohort_id) do update set required_verifiers=excluded.required_verifiers, optional_verifiers=excluded.optional_verifiers, conditional_verifiers=excluded.conditional_verifiers, fanin_policy=excluded.fanin_policy, metadata=verification_cohorts.metadata || excluded.metadata, updated_at=now()", [cohort_id, run_id, args.task_id, json.dumps(required), json.dumps(optional), json.dumps(plan.get("conditional_verifiers") or optional), fanin_policy, json.dumps(cohort_metadata)])
    fanout_task_ids = []
    for role in required:
        verifier_task_id = f"{args.task_id}-verify-{safe_name(role)}"
        verifier_metadata = {"source_of_truth": "postgres", "task_category": "verification", "verification_cohort_id": cohort_id, "source_task_id": args.task_id, "slice_id": slice_id, "verification_plan": plan, "verification_units": verifier_units_for_role(plan, role)}
        required_action = f"Verify developer completion for source task {args.task_id} in cohort {cohort_id}; record verifier receipt for role {role}."
        acceptance = plan.get("acceptance_criteria") or plan.get("closure_requirements") or [f"Given developer completion {args.task_id} when {role} verification finishes then a verifier receipt is recorded for cohort {cohort_id}."]
        conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,true) on conflict (task_id) do update set status='ready', parent_task_id=excluded.parent_task_id, role=excluded.role, required_action=excluded.required_action, acceptance_criteria=excluded.acceptance_criteria, metadata=excluded.metadata, updated_at=now()", [verifier_task_id, run_id, args.task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, role, args.selected_folder or args.worker_cwd, "implementation", "verification_fanin", json.dumps(plan.get("read_scope") or []), json.dumps([]), json.dumps(plan.get("execute_scope") or []), required_action, json.dumps(acceptance), int(plan.get("max_retries") or 3), json.dumps(verifier_metadata)])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'verification_task_enqueued',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, verifier_task_id, json.dumps({"cohort_id": cohort_id, "source_task_id": args.task_id, "role": role})])
        fanout_task_ids.append(verifier_task_id)
    conn.execute("update verification_cohorts set status='fanout_pending', fanout_task_ids=%s::jsonb, updated_at=now() where cohort_id=%s", [json.dumps(fanout_task_ids), cohort_id])
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'verification_cohort_fanned_out',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, args.task_id, json.dumps({"cohort_id": cohort_id, "fanout_task_ids": fanout_task_ids, "source": "worker_supervisor_python"})])
    return {"cohort_id": cohort_id, "fanout_task_ids": fanout_task_ids, "already_fanned_out": False}


def handle_outbox(conn, args, claim_info, claim_id, session_id, payload, file: Path):
    if not payload:
        return False
    if payload.get("__legacy_worker_outbox_path"):
        raise RuntimeError(f"run-scoped worker produced legacy worker-outbox path: {payload.get('__legacy_worker_outbox_path')}")
    repair_blocker_terminal_artifact(payload)
    kind = payload.get("type")
    validate_principal_review_verdict(payload, claim_info, args.role)
    validate_substantive_outbox(payload, args, claim_info, file)
    artifacts = [file.relative_to(run_runtime_root(args.run_id)).as_posix()] + normalize_list(payload.get("artifacts"))
    work_unit = work_unit_metadata_from_claim(claim_info, payload)
    if kind == "handoff":
        if is_work_unit_receipt_only(claim_info, payload):
            raise RuntimeError("receipt-only work-unit cannot create downstream handoff")
        next_role = payload.get("next_role")
        if not next_role:
            next_role = infer_unambiguous_next_role(args, claim_info)
            if not next_role:
                raise RuntimeError("worker-outbox handoff missing next_role")
            payload["next_role"] = next_role
        require_developer_handoff_verification_plan(args, claim_info, payload, next_role)
        validate_handoff_artifacts(payload, args, claim_info)
        task_id = payload.get("task_id")
        if not task_id or task_id == args.task_id:
            task_id = route_child_task_id(args.task_id, next_role, claim_info["run_id"], payload.get("workflow_stage"), payload.get("next_workflow_stage"), payload.get("terminal_artifact"))
        required_action = payload.get("required_action") or payload.get("summary") or "Continue valid CodeFactory handoff."
        acceptance = normalize_list(payload.get("acceptance_criteria"))
        workflow_stage = payload.get("workflow_stage") or claim_info.get("next_workflow_stage") or claim_info.get("workflow_stage")
        next_workflow_stage = payload.get("next_workflow_stage") or workflow_stage
        spawn_required = payload.get("spawn_required") is not False
        handoff_id, packet_rel, selected_packet_rel, packet = write_handoff_packet(args, claim_info, task_id, next_role, workflow_stage, next_workflow_stage, spawn_required, payload, artifacts, file)
        metadata = {"source_of_truth": "postgres", "worker_outbox": artifacts[0], "handoff_id": handoff_id, "handoff_packet_path": selected_packet_rel, "runtime_handoff_packet_path": packet_rel, "terminal_artifact": packet["terminal_artifact"], "artifacts_created": packet["artifacts_created"], "inputs_read": packet["inputs_read"], "source_citations": packet["source_citations"], "delegated_by": args.role, **work_unit, **(payload.get("metadata") or {})}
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
        required_action = f"Read handoff_packet_path={selected_packet_rel} first. Then read terminal_artifact={packet['terminal_artifact']}. {packet['required_action']}"
        verification_fanout = fanout_verification_from_worker_completion(conn, args, claim_info, payload) if should_fanout_developer_verification(args, payload) else None
        if verification_fanout:
            metadata["verification_fanout"] = verification_fanout
        fanin_passed = None
        if verification_fanout:
            fanin_passed = conn.execute("select 1 from verification_fanin_receipts where cohort_id=%s and verdict='pass' limit 1", [verification_fanout["cohort_id"]]).fetchone()
        if verification_fanout and not fanin_passed:
            gated_handoff = {"next_task_id": task_id, "next_role": next_role, "workflow_stage": workflow_stage, "next_workflow_stage": next_workflow_stage, "handoff_packet_path": selected_packet_rel, "runtime_handoff_packet_path": packet_rel, "terminal_artifact": packet["terminal_artifact"], "required_action": required_action, "acceptance_criteria": acceptance, "spawn_required": spawn_required}
            conn.execute("update verification_cohorts set metadata=metadata || %s::jsonb, updated_at=now() where cohort_id=%s", [json.dumps({"gated_direct_handoff": gated_handoff, "developer_handoff_gated_until_fanin": True}), verification_fanout["cohort_id"]])
            conn.execute("update tasks set status='handoff', updated_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
            conn.execute("update task_attempts set status='handoff', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), payload.get("summary") or "developer handoff gated until verification fan-in", args.task_id, claim_id])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'developer_handoff_gated_until_verification_fanin',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"next_task_id": task_id, "next_role": next_role, "verification_fanout": verification_fanout})])
            conn.execute("update worker_processes set status='stopped', stopped_at=now(), exit_code=0 where worker_id=%s", [args.worker_id])
            conn.execute("update handoffs set lifecycle_status='processed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
            conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
            conn.commit()
            return True
        conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,%s) on conflict (task_id) do update set status=case when tasks.status in ('ready','retrying') then 'ready' else tasks.status end, metadata=tasks.metadata || excluded.metadata, required_action=excluded.required_action, updated_at=now()", [task_id, claim_info["run_id"], args.task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, next_role, args.selected_folder or args.worker_cwd, workflow_stage, next_workflow_stage, json.dumps(packet["read_scope"]), json.dumps(packet["edit_scope"]), json.dumps(packet["execute_scope"]), required_action, json.dumps(acceptance), int(payload.get("max_retries") or claim_info.get("max_retries") or 10), json.dumps(metadata), spawn_required])
        pending_payload = {**authoritative_runtime_value(args, payload), "from_agent": args.role, "to_agent": next_role, "task_id": task_id, "parent_task_id": args.task_id, "run_id": claim_info["run_id"], "spawn_required": spawn_required, "handoff_packet_path": selected_packet_rel, "runtime_handoff_packet_path": packet_rel, "terminal_artifact": packet["terminal_artifact"], "artifacts": packet["artifacts"], "artifacts_created": packet["artifacts_created"], "inputs_read": packet["inputs_read"], "source_citations": packet["source_citations"], "read_scope": packet["read_scope"], "edit_scope": packet["edit_scope"]}
        conn.execute("insert into handoffs(handoff_id, run_id, task_id, visioner_task_id, iteration, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'pending',%s,%s,%s::jsonb,%s) on conflict (handoff_id) do update set lifecycle_status=case when handoffs.lifecycle_status in ('pending','claimed') then handoffs.lifecycle_status else excluded.lifecycle_status end, payload=excluded.payload, spawn_required=excluded.spawn_required", [handoff_id, claim_info["run_id"], task_id, claim_info.get("visioner_task_id"), claim_info.get("iteration") or 1, args.role, next_role, workflow_stage, next_workflow_stage, json.dumps(pending_payload), spawn_required])
        conn.execute("update tasks set status='handoff', updated_at=now() where task_id=%s and claim_id=%s", [args.task_id, claim_id])
        conn.execute("update task_attempts set status='handoff', finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [json.dumps(artifacts), payload.get("summary") or "worker-outbox handoff accepted", args.task_id, claim_id])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_handoff',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"next_task_id": task_id, "next_role": next_role, "verification_fanout": verification_fanout})])
    elif kind in {"result", "blocker"}:
        status = "blocked" if kind == "blocker" else payload.get("status") or "done"
        if status not in {"done", "review", "blocked", "failed", "cancelled"}:
            status = "done"
        require_developer_verification_plan(args, claim_info, payload, status)
        verification_fanout = fanout_verification_from_worker_completion(conn, args, claim_info, payload) if should_fanout_developer_verification(args, payload, status) else None
        conn.execute("update tasks set status=%s, claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, updated_at=now() where task_id=%s and claim_id=%s", [status, args.task_id, claim_id])
        update_dag_work_unit_state_for_task(conn, claim_info, args.task_id, status, payload.get("summary") or "worker-outbox result accepted")
        verifier_receipt = record_verifier_receipt_from_worker_output(conn, args, claim_info, payload, artifacts)
        conn.execute("update task_attempts set status=%s, finished_at=now(), artifacts=%s::jsonb, bounded_logs=%s where task_id=%s and claim_id=%s", [status, json.dumps(artifacts), payload.get("summary") or "worker-outbox result accepted", args.task_id, claim_id])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'worker_outbox_result',%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, json.dumps({"status": status, "summary": payload.get("summary") or "", "work_unit": work_unit, "receipt_only": is_work_unit_receipt_only(claim_info, payload), "verifier_receipt": verifier_receipt, "verification_fanout": verification_fanout})])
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
    conn.execute("update worker_processes set status='exited_without_terminal_result', stopped_at=now(), exit_code=1, metadata=coalesce(metadata,'{}'::jsonb) || %s::jsonb where worker_id=%s", [json.dumps({"fallback_outbox": artifacts[0], "selected_folder_fallback_outbox": artifacts[2], "selected_folder_log": artifacts[4], "diagnostics": {"stdout_log": diagnostics.get("stdout_log"), "stderr_log": diagnostics.get("stderr_log"), "chat_log": diagnostics.get("chat_log"), "opencode_json": diagnostics.get("opencode_json"), "git_status": diagnostics.get("git_status")}}), args.worker_id])
    conn.execute("update handoffs set lifecycle_status='failed', completed_at=now() where task_id=%s and lifecycle_status='claimed'", [args.task_id])
    conn.execute("update task_locks set status='released' where task_id=%s and claim_id=%s and status='active'", [args.task_id, claim_id])
    event_type = "principal_review_no_verdict_blocker" if principal_review_blocked else "worker_outbox_fallback_blocker"
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,%s,%s::jsonb)", [f"evt-{uuid.uuid4()}", claim_info["run_id"], args.task_id, event_type, json.dumps({"status": "blocked", "summary": terminal_summary, "failure_class": failure_class, "failure_subclass": failure_subclass, "required_next_owner": required_next_owner, "artifacts": artifacts, "code_changes_detected": code_changes_detected, "diagnostics": {"stdout_log": diagnostics.get("stdout_log"), "stderr_log": diagnostics.get("stderr_log"), "chat_log": diagnostics.get("chat_log"), "opencode_json": diagnostics.get("opencode_json"), "git_status": diagnostics.get("git_status")}})])
    conn.commit()


def creationflags():
    if os.name != "nt":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)


def startupinfo():
    if os.name != "nt":
        return None
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    return info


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
            child = subprocess.Popen(argv, cwd=args.worker_cwd, stdin=subprocess.DEVNULL, stdout=logs[0], stderr=logs[1], creationflags=creationflags(), startupinfo=startupinfo())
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
                payload, file = read_outbox(runtime, args.task_id, args.worker_cwd, args.run_id)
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
                    payload, file = read_outbox(runtime, args.task_id, args.worker_cwd, args.run_id)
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
