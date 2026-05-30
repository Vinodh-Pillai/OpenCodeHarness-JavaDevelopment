#!/usr/bin/env python3
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
import fnmatch
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from chain_policy import NEXT_ROLE_BY_ROLE
from runtime_paths import ROOT, run_runtime_root, service_runtime_root, safe_name


RUNTIME = service_runtime_root()
PROMPT_DIR = RUNTIME / "scheduler" / "prompts"
PROJECT_REGISTRY = RUNTIME / "project-registry.json"
POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
POSTGRES_CONNECT_TIMEOUT_SECONDS = int(os.environ.get("CODEFACTORY_PG_CONNECT_TIMEOUT_SECONDS") or "5")
POLL_SECONDS = max(1, min(3, int(os.environ.get("CODEFACTORY_PY_SCHEDULER_POLL_SECONDS") or os.environ.get("CODEFACTORY_SCHEDULER_POLL_SECONDS") or "2")))
SCHEDULER_WAKEUP_CHANNEL = os.environ.get("CODEFACTORY_SCHEDULER_WAKEUP_CHANNEL") or "codefactory_scheduler_wakeup"


def constrained_int_env(name, default, maximum):
    value = int(os.environ.get(name) or str(default))
    if os.environ.get("CODEFACTORY_ALLOW_EXTERNAL_SCHEDULER_CONCURRENCY") == "1":
        return value
    return min(value, maximum)


GLOBAL_CONCURRENCY = constrained_int_env("CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY", 8, 32)
MAX_SPAWN_PER_POLL = constrained_int_env("CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL", min(GLOBAL_CONCURRENCY, 6), 16)
DEFAULT_MAX_RETRIES = int(os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or "10")
SUPERVISOR_START_LEASE_SECONDS = int(os.environ.get("CODEFACTORY_SUPERVISOR_START_LEASE_SECONDS") or "180")
MAX_LAUNCH_FAILURES = int(os.environ.get("CODEFACTORY_SCHEDULER_MAX_LAUNCH_FAILURES") or "3")

ROLE_CONCURRENCY = {
    "primary-planner": 2,
    "principal-product-owner": 2,
    "principal-planner": 2,
    "principal-engineer": 2,
    "pir-initiator": 1,
    "product-owner": 2,
    "staff-engineer": 2,
    "developer": 3,
    "code-reviewer": 2,
    "tester": 2,
    "ui-tester": 2,
    "security-reviewer": 1,
    "database-reviewer": 1,
    "integration-agent": 1,
    "release-agent": 1,
    "runtime-maintainer": 1,
}
try:
    configured_role_concurrency = json.loads(os.environ.get("CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY") or "{}")
    if os.environ.get("CODEFACTORY_ALLOW_EXTERNAL_SCHEDULER_CONCURRENCY") == "1":
        ROLE_CONCURRENCY.update(configured_role_concurrency)
    else:
        ROLE_CONCURRENCY.update({role: min(int(value), 32) for role, value in configured_role_concurrency.items()})
except Exception:
    pass
ROLE_CONCURRENCY["principal-product-owner"] = min(int(ROLE_CONCURRENCY.get("principal-product-owner", 2)), 32)

ROUTE_HINT_BY_ROLE_AND_STAGE = {
    "staff-engineer": {
        "team_lld": "principal-engineer with workflow_stage=team_lld and next_workflow_stage=principal_technical_review; do not hand directly to developer from team_lld",
        "principal_technical_review": "developer with workflow_stage=developer_ready_story and next_workflow_stage=implementation, or product-owner if story context must be revised",
        "staff_implementation_review": "code-reviewer with workflow_stage=staff_implementation_review and next_workflow_stage=code_review when implementation review passes; otherwise developer with next_workflow_stage=implementation",
    },
    "developer": {
        "developer_ready_story": "staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review after implementation evidence is written; do not hand directly to code-reviewer from initial implementation",
        "implementation": "staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review after implementation evidence is written; use tester/ui-tester only for valid defect loops after review/test stages",
        "code_review": "tester with workflow_stage=code_review and next_workflow_stage=functional_test when code review is accepted and no source edits are made; staff-engineer with workflow_stage=implementation and next_workflow_stage=staff_implementation_review only after code-review fixes are completed; do not hand off to developer itself",
    },
    "code-reviewer": {"code_review": "developer with workflow_stage=code_review and next_workflow_stage=implementation; do not return to staff_implementation_review because that is the prior stage"},
    "tester": {"functional_test": "ui-tester with workflow_stage=functional_test and next_workflow_stage=ui_ux_test when functional validation passes; product-owner closure happens after ui_ux_test"},
}


def connect():
    return psycopg.connect(POSTGRES_URL, row_factory=dict_row, connect_timeout=POSTGRES_CONNECT_TIMEOUT_SECONDS)


def wait_for_scheduler_wakeup(timeout_seconds):
    if os.environ.get("CODEFACTORY_SCHEDULER_NOTIFY") == "0":
        time.sleep(timeout_seconds)
        return "poll_timeout"
    try:
        with connect() as conn:
            conn.autocommit = True
            conn.execute(f"LISTEN {SCHEDULER_WAKEUP_CHANNEL}")
            for _notify in conn.notifies(timeout=timeout_seconds, stop_after=1):
                return "notify"
            return "poll_timeout"
    except Exception:
        time.sleep(timeout_seconds)
        return "listen_fallback"


def safe_artifact_stem(value, max_length=80):
    text = safe_name(value, "artifact")
    if len(text) <= max_length:
        return text
    digest = hashlib.sha256(text.encode()).hexdigest()[:12]
    return f"{text[: max(12, max_length - len(digest) - 1)]}-{digest}"


def resolve_selected_folder(value):
    if not value:
        raise RuntimeError("selected_folder is required")
    text = str(value)
    path = Path(text)
    if path.is_absolute():
        resolved = path.resolve()
        if not resolved.is_dir():
            raise RuntimeError(f"selected_folder does not exist or is not a directory: {resolved}")
        return resolved
    try:
        registry = json.loads(PROJECT_REGISTRY.read_text(encoding="utf-8"))
        registered = registry.get("projects", {}).get(text, {}).get("path") or registry.get(text)
        if registered:
            resolved = Path(registered).resolve()
            if not resolved.is_dir():
                raise RuntimeError(f"registered selected_folder does not exist or is not a directory: {resolved}")
            return resolved
    except Exception:
        pass
    if text == ".":
        raise RuntimeError("selected_folder '.' is not valid in persisted scheduler tasks; enqueue the canonical selected project path")
    resolved = (ROOT / text).resolve()
    if resolved.is_dir():
        return resolved
    raise RuntimeError(f"selected_folder must be absolute or registered alias: {text}")


def task_category(task):
    metadata = task.get("metadata") or {}
    if metadata.get("task_category"):
        return metadata["task_category"]
    role = task.get("role")
    if role in {"visioner", "primary-planner", "principal-product-owner", "principal-planner", "pir-initiator", "product-owner"}:
        return "planning"
    if role in {"principal-engineer", "staff-engineer"}:
        return "architecture_review"
    if role == "developer":
        return "implementation"
    if role in {"tester", "ui-tester", "test-lead", "e2e-runner"}:
        return "functional_test"
    if role in {"code-reviewer", "security-reviewer", "database-reviewer", "integration-agent"}:
        return "review"
    if role == "release-agent":
        return "release_validation"
    return "runtime_maintenance"


def next_role_hint(task):
    role = task.get("role") or ""
    stage = task.get("workflow_stage") or ""
    next_stage = task.get("next_workflow_stage") or stage
    return ROUTE_HINT_BY_ROLE_AND_STAGE.get(role, {}).get(stage) or ROUTE_HINT_BY_ROLE_AND_STAGE.get(role, {}).get(next_stage) or NEXT_ROLE_BY_ROLE.get(role) or "the next role allowed by chain-of-command.json"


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


def extract_active_pii_id(task):
    metadata = task.get("metadata") or {}
    values = [
        metadata.get("active_pii_id"),
        metadata.get("pii_id"),
        metadata.get("terminal_artifact"),
        task.get("required_action"),
    ]
    for key in ("artifact_paths", "expected_artifacts", "artifacts", "read_scope", "acceptance_criteria"):
        value = task.get(key)
        values.extend(value if isinstance(value, list) else [value])
    for value in values:
        if value is None:
            continue
        match = re.search(r"\bpii[-_ ]?(\d{1,3})\b", str(value), flags=re.IGNORECASE)
        if match:
            return f"pii-{int(match.group(1)):02d}"
    return None


def canonical_artifact_guidance(task):
    stage = task.get("next_workflow_stage") or task.get("workflow_stage") or ""
    template = CANONICAL_TERMINAL_ARTIFACTS.get((task.get("role"), stage))
    if not template:
        return "The substantive artifact must live under the task-owned canonical role path for this role/stage and match terminal_artifact exactly."
    if "{pii_id}" in template:
        pii_id = extract_active_pii_id(task) or "<active-pii-id>"
        expected = template.format(pii_id=pii_id)
    else:
        expected = template
    rel = runtime_rel_under_current(expected) or expected
    expected = selected_run_runtime_rel(task["run_id"], rel)
    guidance = f"The substantive artifact must live under the task-owned canonical role path for this active PII/stage. For this task use exactly: {expected}."
    if task.get("role") == "primary-planner":
        guidance += " Primary-planner artifact contract: terminal_artifact and artifacts_created must include exactly this canonical planning brief as the substantive role artifact. Do not use legacy runtime paths or a run-specific planning filename. In the worker-outbox handoff artifacts list, include only artifacts that already exist in the selected folder; if a read_scope or source path such as a PII README is missing, cite it only in assumptions, risks, or blocker details, never as a handoff artifact. If required source files are missing, either continue from available intake with a reversible assumption or write a type=blocker worker-outbox; do not produce a handoff that declares missing artifacts."
    return guidance


def selected_run_runtime_rel(run_id, rel=""):
    safe = safe_name(run_id)
    prefix = f".agent-runtime/runs/{safe}/current"
    return f"{prefix}/{rel}" if rel else prefix


def runtime_rel_under_current(ref):
    text = str(ref or "").strip().replace("\\", "/")
    legacy_prefix = ".agent-runtime/current/"
    if text.startswith(legacy_prefix):
        return text[len(legacy_prefix):]
    marker = "/current/"
    if text.startswith(".agent-runtime/runs/") and marker in text:
        return text.split(marker, 1)[1]
    return None


def prompt_runtime_ref(task, selected_root, ref):
    text = str(ref or "").strip().replace("\\", "/")
    rel = runtime_rel_under_current(text)
    if not rel:
        return text
    run_ref = selected_run_runtime_rel(task["run_id"], rel)
    run_path = selected_root / run_ref
    legacy_path = selected_root / ".agent-runtime" / "current" / rel
    if run_path.exists():
        return run_ref
    if legacy_path.exists():
        try:
            run_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(legacy_path, run_path)
            return run_ref
        except Exception:
            return run_ref
    return text if text.startswith(".agent-runtime/runs/") else run_ref


def prompt_runtime_refs(task, selected_root, value):
    if isinstance(value, str):
        return prompt_runtime_ref(task, selected_root, value)
    if isinstance(value, list):
        return [prompt_runtime_refs(task, selected_root, item) for item in value]
    if isinstance(value, dict):
        return {key: prompt_runtime_refs(task, selected_root, item) for key, item in value.items()}
    return value


def relative_application_roots(selected_root):
    roots = []
    for candidate in [selected_root / "projects", selected_root.parent / "projects"]:
        try:
            resolved = candidate.resolve()
            if resolved.is_dir():
                roots.append(resolved.relative_to(selected_root).as_posix())
        except Exception:
            continue
    return sorted(set(roots))


def principal_review_verdict_instructions(task):
    if task.get("role") != "principal-engineer":
        return []
    if task.get("workflow_stage") != "team_lld" or task.get("next_workflow_stage") != "principal_technical_review":
        return []
    pii_id = extract_active_pii_id(task) or "<active-pii-id>"
    return [
        "Principal technical review is a bounded verdict task, not open-ended architecture discovery.",
        "Read only the handoff packet, the parent LLD, and the cited requirement/source files needed to check the four acceptance criteria; do not keep expanding context after those criteria can be judged.",
        f"Before reading optional context, draft {selected_run_runtime_rel(task['run_id'], f'engineering/{pii_id}-principal-review.md')} with sections Verdict, Evidence Checked, Findings, Required Changes, and Next Route; update it as needed.",
        "Principal technical review gate: the worker-outbox JSON must include verdict exactly one of approved, rejected, changes_required, or blocked.",
        "Do not imply approval in summary text; put the explicit verdict in the top-level verdict field.",
        "Use verdict=approved only when handing off approved developer-ready work to the next valid owner with route_only=false and preserved developer constraints.",
        "Use verdict=changes_required or rejected when returning technical changes; use verdict=blocked only for a real blocker.",
        "If you cannot complete the review within the bounded context, write verdict=blocked with a type=blocker worker-outbox instead of continuing to read more files.",
    ]


def worker_outbox_skeleton(task):
    role = task.get("role") or "<role>"
    kind = "blocker" if role == "developer" else "handoff"
    next_role = next_role_hint(task) if kind == "handoff" else "<omit for blocker>"
    skeleton = {
        "role": role,
        "type": kind,
        "task_id": "<next task id for handoff; current task id for blocker/result>",
        "workflow_stage": task.get("next_workflow_stage") or task.get("workflow_stage") or "<current workflow stage>",
        "next_workflow_stage": "<next workflow stage>",
        "summary": "<evidence-backed summary; do not invent role decisions>",
        "required_action": "spawn_required: true. <next bounded action>",
        "acceptance_criteria": task.get("acceptance_criteria") or ["<Given/When/Then criterion>"],
        "read_scope": task.get("read_scope") or [],
        "edit_scope": task.get("edit_scope") or [],
        "execute_scope": task.get("execute_scope") or [],
        "artifacts": ["<existing artifact paths for handoff/result/blocker>"],
        "artifacts_created": ["<terminal_artifact and any other artifacts created by this worker>"],
        "terminal_artifact": canonical_artifact_guidance(task).split("exactly: ")[-1].rstrip(".") if "exactly: " in canonical_artifact_guidance(task) else "<separate substantive artifact path, not worker-outbox>",
        "inputs_read": ["<project-relative files actually read>"],
        "source_citations": ["<file:line or artifact section citations supporting decisions>"],
        "role_decisions": ["<decision made by this role from cited evidence; leave blocker-specific if blocked>"],
        "spawn_required": True,
        "route_only": False,
    }
    if kind == "handoff":
        skeleton["next_role"] = next_role
    if role == "developer":
        skeleton["implementation_target"] = "<files/features implemented or attempted>"
        skeleton["validation"] = ["<commands run and pass/fail, or exact reason validation could not run>"]
        skeleton["type"] = "handoff"
        skeleton["next_role"] = "staff-engineer"
        skeleton["next_workflow_stage"] = "staff_implementation_review"
    elif kind == "blocker":
        skeleton["validation"] = ["<validation attempted or exact blocker preventing validation>"]
        skeleton["failure_class"] = "<specific failure class>"
        skeleton["failure_subclass"] = "<specific cause>"
        skeleton["required_next_owner"] = "<role that can unblock>"
    return json.dumps(skeleton, indent=2)


def is_principal_review_task(task):
    return (
        task.get("role") == "principal-engineer"
        and task.get("workflow_stage") == "team_lld"
        and task.get("next_workflow_stage") == "principal_technical_review"
    )


def retry_model_override_for(task):
    metadata = task.get("metadata") or {}
    retry_context = metadata.get("retry_context") if isinstance(metadata.get("retry_context"), dict) else {}
    run_id = str(task.get("run_id") or "")
    required_action = str(task.get("required_action") or "")
    if "mortgage-pricing-pilot-20260528-001" in run_id or "gpt55_all_workers" in run_id or "GPT-5.5 for all" in required_action or "GPT-5.5-only" in required_action:
        return "openai/gpt-5.5"
    explicit = metadata.get("retry_model_override") or retry_context.get("model_override")
    if explicit:
        return str(explicit)
    if int(task.get("attempt") or task.get("retry_count") or 0) > 0:
        return "openai/gpt-5.5"
    text = "\n".join([str(task.get("task_id") or ""), str(task.get("required_action") or ""), json.dumps(metadata)])
    if "retry_model_override" in text or "model_override" in text or "-retry-" in str(task.get("task_id") or "") or retry_context:
        return "openai/gpt-5.5"
    return ""


def build_prompt(task, resolved_selected_folder):
    category = task_category(task)
    safe_task_id = safe_artifact_stem(task["task_id"])
    selected_root = Path(resolved_selected_folder).resolve()
    outbox_path = selected_run_runtime_rel(task["run_id"], f"worker-outbox/{safe_task_id}.json")
    startup_receipt_path = selected_run_runtime_rel(task["run_id"], f"sessions/{safe_task_id}/{task['role']}.startup.json")
    metadata = task.get("metadata") or {}
    metadata = prompt_runtime_refs(task, selected_root, metadata)
    retry_context = metadata.get("retry_context") if isinstance(metadata.get("retry_context"), dict) else {}
    retry_model_override = retry_model_override_for(task)
    retry_summary = str(retry_context.get("summary") or "")
    retry_strategy = str(retry_context.get("recommended_strategy") or "")
    developer_terminal_retry = (
        task.get("role") == "developer"
        and (retry_context.get("failure_class") in {"missing_handoff", "stuck_subagent", "model_failure"})
        and ("worker-outbox" in retry_summary or "terminal" in retry_summary or "implementation-result" in retry_strategy)
    )
    task_packet = {
        "required_action": task.get("required_action") or "",
        "acceptance_criteria": task.get("acceptance_criteria") or [],
        "read_scope": task.get("read_scope") or [],
        "edit_scope": task.get("edit_scope") or [],
        "execute_scope": task.get("execute_scope") or [],
        "handoff_packet_path": metadata.get("handoff_packet_path"),
        "terminal_artifact": metadata.get("terminal_artifact"),
        "parent_worker_outbox": metadata.get("worker_outbox"),
        "retry_context": retry_context,
        "retry_model_override": retry_model_override,
        "model_routing_policy": "codefactory_retry_gpt_5_5" if retry_model_override else "codefactory_first_attempt_role_local_model",
    }
    if category in {"route_only", "planning_route"}:
        return "\n".join([
            "CodeFactory route-only worker bootstrap.",
            "context_mode: route_only_fast_path",
            f"task_id: {task['task_id']}",
            f"role: {task['role']}",
            f"selected_folder: {task.get('selected_folder')}",
            f"run_id: {task['run_id']}",
            f"selected_run_runtime_root: {selected_run_runtime_rel(task['run_id'])}",
            f"worker_outbox_path: {outbox_path}",
            f"next_role_hint: {next_role_hint(task)}",
            f"task_packet: {json.dumps(task_packet)}",
            f"Run-scoped hard rule: write new lifecycle artifacts only under selected_run_runtime_root={selected_run_runtime_rel(task['run_id'])}. Legacy .agent-runtime/current is read-only compatibility evidence and must not appear in worker-outbox fields unless explicitly prefixed legacy-read:evidence:",
            "Do not read application source, do not plan, do not call runtime/orchestration tools.",
            "Immediately write exactly one worker-outbox JSON with type=handoff, next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true.",
            "Finish after worker_outbox_path exists. The supervisor will mutate PostgreSQL and launch the receiver.",
        ])
    developer_retry_instructions = []
    if developer_terminal_retry:
        pii_id = extract_active_pii_id(task) or "<active-pii-id>"
        implementation_result = selected_run_runtime_rel(task['run_id'], f"developer/{pii_id}-implementation-result.md")
        developer_retry_instructions = [
            "Developer terminal-recovery mode is evidence-first, not broad implementation mode. The previous worker already changed files; your job is to inspect that partial state, validate or finish the smallest compile/evidence gap, then write the terminal implementation result and worker-outbox.",
            "Developer terminal-recovery hard stop: do not expand the design, do not re-read the whole service, and do not add new framework/build tooling. If more than ten tool calls are needed before writing the worker-outbox, stop and write a type=blocker outbox with the exact remaining gap.",
            f"Developer terminal-recovery clean-exit guard: after every validation command or code edit, either immediately write/update {implementation_result} and worker_outbox_path, or write a type=blocker worker-outbox with the exact next compile/test error. Do not continue to another assistant turn with only a narrative plan.",
            f"Developer terminal-recovery order: 1) read handoff_packet_path, 2) read terminal_artifact_from_parent, 3) read existing {implementation_result} if present, 4) inspect current PII-specific diff/status, 5) run only declared execute_scope validation when the declared entrypoint exists, 6) write {implementation_result}, 7) write worker_outbox_path.",
            "Developer terminal-recovery after validation failure: fix only one direct compile/test error if it is in edit_scope and obvious from the validation output; then rerun that validation once and write the implementation receipt plus worker-outbox. If another failure remains, write a blocker outbox instead of continuing broad repair.",
            "Developer retry mode: prior attempts produced tool activity but no implementation terminal artifact or worker-outbox. Do not diagnose the local implementation model as failed solely from elapsed time or content:null; tools are available and must be used directly.",
            f"Developer retry changed strategy: after reading the handoff packet and developer-ready packet, immediately create or update {implementation_result} as a live implementation receipt before broad exploration. Keep it current with files changed, validation attempted, blockers, and remaining work.",
            f"Developer retry changed strategy: inspect only the smallest set of files needed to complete or verify {pii_id.upper()}. Do not launch native /task delegation, do not perform broad recursive exploration, and do not spend the retry only reading files.",
            "Developer retry narrowed validation rule: use only the task execute_scope validation commands from the declared workdir. Do not generate Gradle wrappers, do not call global Gradle through cmd or powershell, and do not invent alternate validation entrypoints. If the declared validation entrypoint is missing, update the implementation receipt and write a type=blocker worker-outbox immediately with that concrete cause.",
            "Developer retry stall guard: after the startup receipt and live implementation receipt exist, every further step must either change an in-scope project file, run an allowed validation command, or update the worker-outbox. Do not end a model turn with only an intent to run a command; if the next command cannot be issued safely, write the blocker outbox now.",
            f"Developer retry changed strategy: before exit, write {outbox_path} with type=handoff to staff-engineer if implementation evidence exists, or type=blocker with concrete root cause if blocked. The outbox must name {implementation_result} as terminal_artifact when implementation evidence exists.",
            "Developer retry changed strategy: retry_model_override is openai/gpt-5.5 for this replacement attempt. Preserve the same task scope, artifacts, and handoff route; do not route directly to Product Owner or code-reviewer.",
        ]
    return "\n".join([
        "CodeFactory scheduler worker bootstrap.",
        "context_mode: slim",
        f"task_category: {category}",
        f"task_id: {task['task_id']}",
        f"role: {task['role']}",
        f"worker_runner_agent: {task['role']}",
        f"delegate_role: {task['role']}",
        f"retry_model_override: {retry_model_override or '<none>'}",
        "launch_contract: OpenCode is launched with --agent equal to role. The selected folder is provisioned with the CodeFactory OpenCode catalog before launch; do not act as a generic/default agent.",
        f"selected_folder: {task.get('selected_folder')}",
        f"resolved_selected_folder: {resolved_selected_folder}",
        f"run_id: {task['run_id']}",
        "runtime_reference: postgres tasks/handoffs tables",
        f"artifact_mirror_root: {run_runtime_root(task['run_id']).as_posix()}",
        f"selected_run_runtime_root: {selected_run_runtime_rel(task['run_id'])}",
        f"application_source_roots_relative_to_selected_folder: {json.dumps(relative_application_roots(selected_root))}",
        "Runtime artifact paths are relative to the run runtime root. Source paths remain relative to the selected application folder.",
        "Treat selected_folder as project-relative context only. Use resolved_selected_folder only as process cwd/display context; do not put absolute paths in worker-outbox JSON, handoff payloads, artifacts, read_scope, edit_scope, or execute_scope.",
        f"startup_receipt_path: {startup_receipt_path}",
        f"handoff_packet_path: {(task.get('metadata') or {}).get('handoff_packet_path') or '<initial-task-no-handoff-packet>'}",
        f"terminal_artifact_from_parent: {(task.get('metadata') or {}).get('terminal_artifact') or '<none>'}",
        "The worker_supervisor has already claimed this DB task before launching you.",
        "Supervisor owns heartbeat, lease extension, and output-based progress detection. Do not call heartbeat tools.",
        "Do not call cf_runtime_enqueue_task from this worker. Core delegation is handled by worker_supervisor after it reads your worker-outbox artifact.",
        "Do not use native OpenCode /task delegation or task-tool delegation from scheduler workers. If parallel work is required, create durable scheduler/shard receipts through the allowed runtime contract; otherwise do the bounded work directly and write this worker's terminal artifact.",
        f"worker_outbox_path: {outbox_path}",
        f"next_role_hint: {next_role_hint(task)}",
        f"task_packet: {json.dumps(prompt_runtime_refs(task, selected_root, task_packet))}",
        *developer_retry_instructions,
        "Mandatory first action after reading this prompt: confirm the active persona equals role/delegate_role in startup_receipt_path JSON before any directory reads, source reads, analysis, planning, or tool calls.",
        "Materialize inputs_read as the project-relative files actually opened or inspected during this worker attempt, including handoff_packet_path and terminal_artifact_from_parent when present. Do not leave inputs_read empty; if the required input is missing, write a blocker with the missing path in inputs_read and source_citations.",
        "If handoff_packet_path is present, read that exact project-relative file next. Then read terminal_artifact_from_parent. If either file is missing or inconsistent, write a type=blocker worker-outbox and stop; do not continue from memory or search guesses.",
        f"Write exactly one worker-outbox JSON artifact at {outbox_path} before exit. Do not reuse, edit, rename, or infer from any other worker-outbox file. New lifecycle artifacts for this run must be written only under selected_run_runtime_root={selected_run_runtime_rel(task['run_id'])}.",
        "Run-scoped hard rule: .agent-runtime/current is read-only legacy fallback. It must not appear in worker-outbox fields terminal_artifact, artifacts, artifacts_created, required_action, read_scope, edit_scope, handoff_packet_path, runtime_handoff_packet_path, or source_citations except source_citations/inputs_read entries explicitly prefixed legacy-read:evidence:.",
        "The worker-outbox JSON must include role, type=handoff to continue to the next role, type=result only for true terminal product/mission closure evidence, or type=blocker for a safe stop.",
        "For type=handoff include next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true unless this is a parent-return handoff.",
        "If role=staff-engineer and next_role=developer, the worker-outbox JSON itself must include implementation_model, validation, edit_scope, and expected developer artifacts/required outputs; do not rely only on the terminal artifact for those words.",
        "Exact worker-outbox JSON skeleton to copy and fill. Keep every key unless explicitly marked omit; replace placeholders with cited facts only:",
        worker_outbox_skeleton(task),
        "Substantive role artifact gate: because this is not the initial Visioner route-only task, your worker-outbox will be rejected unless route_only=false and you create a separate substantive artifact outside worker-outbox.",
        canonical_artifact_guidance(task),
        "Your worker-outbox must include inputs_read, artifacts_created, source_citations, role_decisions, implementation_target when implementation or developer work is involved, and terminal_artifact. terminal_artifact must point to the separate substantive artifact, not to the worker-outbox JSON itself. role_decisions must be concrete decisions this role made from cited evidence; use a blocker decision when blocked rather than omitting the field.",
        f"Planning/product/engineering/developer roles must cite {selected_run_runtime_rel(task['run_id'], 'intake/requirement-source-index.md')} when that artifact exists, or legacy-read:evidence:.agent-runtime/current/intake/requirement-source-index.md only when actually reading old artifacts. Also cite actual requirement or project sources that exist and were read, such as Mortgage Rules and Pricing Engine.md, Mortgage Dynamic Pricing PII Plans.md, world-class-pricing-engine/, or projects/. Do not list missing requirement/source files as handoff artifacts.",
        "Do not delegate until you have added role-specific value in the substantive artifact: requirement enrichment, PII slice plan, team/scope design, story context, LLD/developer-ready packet, implementation evidence tied to exact files and validation, review evidence, or test evidence as appropriate for your role.",
        f"For {task['role']} work, follow this exact route hint when applicable: {next_role_hint(task)}. Do not mark done while delegated work remains.",
        *principal_review_verdict_instructions(task),
        "Finish only after worker_outbox_path exists and contains valid JSON. The supervisor will mutate PostgreSQL and enqueue the next task deterministically.",
    ])


def active_counts(conn):
    rows = conn.execute("select role, count(*) as count from tasks where status in ('claimed','running') group by role").fetchall()
    role_counts = {row["role"]: int(row["count"]) for row in rows}
    total = sum(role_counts.values())
    return total, role_counts


def fair_ready_tasks(conn, capacity):
    return conn.execute("""
        with ranked as (
          select *, row_number() over (partition by role order by created_at) as role_rank
          from tasks
          where status in ('ready','retrying')
            and spawn_required=true
            and coalesce((metadata->>'launch_not_before')::timestamptz, '-infinity'::timestamptz) <= now()
            and coalesce(metadata->'blocked_context'->>'failure_class','') <> 'invalid_handoff_artifact'
        )
        select * from ranked
        order by role_rank, created_at
        limit %s
    """, [max(capacity * 3, capacity)]).fetchall()


def windows_creationflags():
    if os.name != "nt":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)


def windows_startupinfo():
    if os.name != "nt":
        return None
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    return info


def normalize_scope_entry(entry):
    raw = str(entry or "").strip().replace("\\", "/")
    if not raw or raw in {".", "**", "**/*"}:
        return "**"
    if raw.startswith("/") or raw.startswith("~/") or raw.startswith("~\\") or raw.startswith("//") or ".." in raw.split("/") or (len(raw) > 2 and raw[1] == ":"):
        return "**"
    while raw.startswith("./"):
        raw = raw[2:]
    return raw.rstrip("/") or "**"


def canonical_edit_scope(task):
    scope = task.get("edit_scope") or []
    if isinstance(scope, str):
        scope = [scope]
    result = [normalize_scope_entry(item) for item in scope]
    return result or []


def scope_base(entry):
    if entry == "**":
        return "", "all"
    if entry.endswith("/**"):
        return entry[:-3].rstrip("/"), "dir"
    if any(ch in entry for ch in "*?["):
        return entry, "glob"
    return entry.rstrip("/"), "literal"


def scope_entries_overlap(left, right):
    left, right = normalize_scope_entry(left), normalize_scope_entry(right)
    left_base, left_kind = scope_base(left)
    right_base, right_kind = scope_base(right)
    if left_kind == "all" or right_kind == "all":
        return True
    if left_kind == "glob" and (fnmatch.fnmatch(right_base, left_base) or fnmatch.fnmatch(right_base + "/x", left_base)):
        return True
    if right_kind == "glob" and (fnmatch.fnmatch(left_base, right_base) or fnmatch.fnmatch(left_base + "/x", right_base)):
        return True
    if left_kind == "glob" or right_kind == "glob":
        return left_base == right_base
    return left_base == right_base or left_base.startswith(right_base + "/") or right_base.startswith(left_base + "/")


def scope_overlaps(candidate_scope, active_scope):
    if not candidate_scope or not active_scope:
        return False
    return any(scope_entries_overlap(candidate, active) for candidate in candidate_scope for active in active_scope)


def active_lock_conflict(conn, task, candidate_scope):
    if not candidate_scope:
        return None
    rows = conn.execute("select * from task_locks where run_id=%s and status='active' and coalesce(lease_expires_at, now() + interval '1 second') > now() and task_id <> %s", [task["run_id"], task["task_id"]]).fetchall()
    for row in rows:
        canonical = row.get("canonical_scope") or {}
        active_scope = canonical.get("canonical_edit_scope") or canonical.get("edit_scope") or []
        if isinstance(active_scope, str):
            active_scope = [active_scope]
        active_scope = [normalize_scope_entry(item) for item in active_scope]
        if scope_overlaps(candidate_scope, active_scope):
            return row
    return None


def spawn_worker(conn, task):
    safe_task_id = safe_artifact_stem(task["task_id"])
    worker_id = safe_name(f"worker-{safe_task_id}-{uuid.uuid4()}")
    claim_id = safe_name(f"claim-{safe_task_id}-{uuid.uuid4()}")
    conn.execute("select pg_advisory_xact_lock(hashtext(%s))", [task["run_id"]])
    conn.execute("update task_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
    candidate_edit_scope = canonical_edit_scope(task)
    conflict = active_lock_conflict(conn, task, candidate_edit_scope)
    if conflict:
        conn.execute("update tasks set metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{lock_wait_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps({"conflicting_task_id": conflict.get("task_id"), "lock_id": conflict.get("lock_id"), "reason": "overlapping_edit_scope"}), task["task_id"]])
        return None
    reserved = conn.execute("update tasks set status='claimed', claim_id=%s, worker_id=%s, spawned_at=coalesce(spawned_at, now()), heartbeat_at=now(), lease_expires_at=now()+(%s::text || ' seconds')::interval, updated_at=now(), metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{supervisor_starting}', %s::jsonb) where task_id=%s and role=%s and status in ('ready','retrying') and claim_id is null and attempt < max_retries and coalesce((metadata->>'launch_not_before')::timestamptz, '-infinity'::timestamptz) <= now() and coalesce(metadata->'blocked_context'->>'failure_class','') <> 'invalid_handoff_artifact' and not exists (select 1 from worker_processes wp where wp.task_id=tasks.task_id and wp.status in ('supervisor_spawned','running')) returning *", [claim_id, worker_id, str(SUPERVISOR_START_LEASE_SECONDS), json.dumps({"worker_id": worker_id, "claim_id": claim_id, "lease_seconds": SUPERVISOR_START_LEASE_SECONDS}), task["task_id"], task["role"]]).fetchone()
    if not reserved:
        return None
    task = dict(reserved)
    conn.execute("insert into task_locks(lock_id, run_id, task_id, agent_role, worker_id, claim_id, selected_folder, canonical_scope, status, lease_expires_at, heartbeat_at, recovery_owner) values (%s,%s,%s,%s,%s,%s,%s,%s::jsonb,'active',now()+(%s::text || ' seconds')::interval,now(),%s) on conflict do nothing", [f"lock-{task['task_id']}", task["run_id"], task["task_id"], task["role"], worker_id, claim_id, task["selected_folder"], json.dumps({"read_scope": task.get("read_scope") or [], "edit_scope": task.get("edit_scope") or [], "execute_scope": task.get("execute_scope") or [], "canonical_edit_scope": candidate_edit_scope}), str(SUPERVISOR_START_LEASE_SECONDS), task.get("parent_task_id") or task.get("role")])
    metadata = task.get("metadata") or {}
    retry_context = metadata.get("retry_context") if isinstance(metadata.get("retry_context"), dict) else {}
    retry_model_override = retry_model_override_for(task)
    worker_cwd = resolve_selected_folder(task["selected_folder"])
    task_runtime = run_runtime_root(task["run_id"])
    prompt_dir = task_runtime / "scheduler" / "prompts"
    outbox_dir = task_runtime / "worker-outbox"
    prompt_dir.mkdir(parents=True, exist_ok=True)
    outbox_dir.mkdir(parents=True, exist_ok=True)
    prompt_path = prompt_dir / f"{safe_task_id}-{task['role']}.md"
    archive_prompt_dir = prompt_dir / "archived"
    archive_prompt_dir.mkdir(parents=True, exist_ok=True)
    for existing in prompt_dir.glob(f"*-{task['role']}.md"):
        if existing != prompt_path:
            archived_name = f"{existing.stem}.{int(time.time() * 1000)}{existing.suffix}"
            shutil.move(str(existing), str(archive_prompt_dir / archived_name))
    (outbox_dir / f"{safe_task_id}.json").unlink(missing_ok=True)
    prompt_path.write_text(build_prompt(task, worker_cwd), encoding="utf-8")
    supervisor = ROOT / "codefactory-platform" / "backend" / "worker_supervisor_python.py"
    if os.environ.get("CODEFACTORY_ALLOW_EXTERNAL_WORKER_SUPERVISOR") == "1" and os.environ.get("CODEFACTORY_WORKER_SUPERVISOR"):
        supervisor = Path(os.environ["CODEFACTORY_WORKER_SUPERVISOR"])
    argv = [sys.executable, str(supervisor), "--task_id", task["task_id"], "--role", task["role"], "--worker_id", worker_id, "--claim_id", claim_id, "--selected_folder", task["selected_folder"], "--prompt_file", str(prompt_path), "--worker_cwd", str(worker_cwd), "--run_id", task["run_id"]]
    if retry_model_override:
        argv.extend(["--model", retry_model_override])
    prompt_relative = prompt_path.relative_to(task_runtime).as_posix()
    conn.execute("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, heartbeat_at, metadata) values (%s,%s,%s,%s,%s,%s::jsonb,'supervisor_spawned',now(),%s::jsonb) on conflict (worker_id) do update set status='supervisor_spawned', heartbeat_at=now(), metadata=excluded.metadata", [worker_id, task["run_id"], task["task_id"], task["role"], task["selected_folder"], json.dumps(argv), json.dumps({"heartbeat_owner": "worker_supervisor_python", "supervisor_pid": None, "prompt_path": prompt_relative, "prompt_file": str(prompt_path), "resolved_selected_folder": str(worker_cwd), "runtime_root": str(task_runtime), "visioner_task_id": task.get("visioner_task_id"), "iteration": task.get("iteration") or 1})])
    env = {**os.environ, "CODEFACTORY_SELECTED_FOLDER": str(worker_cwd), "CODEFACTORY_RUN_ID": task["run_id"]}
    if retry_model_override:
        env["CODEFACTORY_WORKER_MODEL_OVERRIDE"] = retry_model_override
    try:
        proc = subprocess.Popen(argv, cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, creationflags=windows_creationflags(), startupinfo=windows_startupinfo(), close_fds=True)
    except Exception as error:
        launch_failures = int(metadata.get("launch_failures") or 0) + 1
        summary = f"worker supervisor launch failed: {type(error).__name__}: {error}"
        context = {"failure_class": "supervisor_launch_failed", "summary": summary, "recommended_strategy": "retry after scheduler launch backoff", "launch_failures": launch_failures, "model_override": "openai/gpt-5.5"}
        conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,'supervisor_launch_failed',%s,now(),%s,'[]'::jsonb) on conflict do nothing", [f"failure-{task['task_id']}-{int(time.time()*1000)}", task["run_id"], task["task_id"], task.get("attempt") or 0, summary, context["recommended_strategy"]])
        if launch_failures >= MAX_LAUNCH_FAILURES:
            conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), '{launch_failures}', to_jsonb(%s::int)), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(context), launch_failures, task["task_id"], claim_id])
            conn.execute("update handoffs set lifecycle_status='failed', completed_at=coalesce(completed_at, now()) where task_id=%s and lifecycle_status in ('pending','claimed')", [task["task_id"]])
        else:
            conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(jsonb_set(jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), '{launch_failures}', to_jsonb(%s::int)), '{launch_not_before}', to_jsonb((now() + (%s::text || ' seconds')::interval)::text)), updated_at=now() where task_id=%s and claim_id=%s", [json.dumps(context), launch_failures, str(min(300, 30 * launch_failures)), task["task_id"], claim_id])
            conn.execute("update handoffs set lifecycle_status='pending', claimed_at=null where task_id=%s and lifecycle_status='claimed'", [task["task_id"]])
        conn.execute("update worker_processes set status='launch_failed', stopped_at=now(), exit_code=1, metadata=metadata || %s::jsonb where worker_id=%s", [json.dumps({"launch_error": summary}), worker_id])
        return None
    conn.execute("update worker_processes set pid=%s, heartbeat_at=now() where worker_id=%s", [proc.pid, worker_id])
    return {"worker_id": worker_id, "task_id": task["task_id"], "role": task["role"], "pid": proc.pid}


def reap_stale(conn):
    conn.execute("update task_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
    rows = conn.execute("select * from tasks where coalesce(metadata->'blocked_context'->>'failure_class','') <> 'invalid_handoff_artifact' and not exists (select 1 from worker_processes wp where wp.task_id=tasks.task_id and wp.status in ('supervisor_spawned','running')) and ((status in ('claimed','running') and lease_expires_at is not null and lease_expires_at < now()) or (status='claimed' and lease_expires_at is null and updated_at < now() - interval '60 seconds'))").fetchall()
    for task in rows:
        context = {"failure_class": "stuck_subagent", "summary": "lease expired without recent heartbeat", "recommended_strategy": "restart with prior attempt context"}
        conn.execute("insert into task_failures(failure_id, run_id, task_id, attempt, failure_class, summary, last_heartbeat_at, recommended_strategy, artifacts) values (%s,%s,%s,%s,'stuck_subagent',%s,%s,%s,'[]'::jsonb) on conflict do nothing", [f"failure-{task['task_id']}-{int(time.time()*1000)}", task["run_id"], task["task_id"], task.get("attempt") or 0, context["summary"], task.get("heartbeat_at"), context["recommended_strategy"]])
        if is_principal_review_task(task):
            context = {
                **context,
                "failure_subclass": "principal_review_no_verdict",
                "summary": "principal technical review lost heartbeat without verdict or handoff; no approval synthesized",
                "recommended_strategy": "retry principal review only with bounded verdict-specific prompt strategy",
                "required_next_owner": "runtime-maintainer",
                "no_approval_synthesized": True,
            }
            conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
            conn.execute("update task_attempts set status='blocked', finished_at=now(), bounded_logs=%s where task_id=%s and claim_id=%s and status in ('claimed','running')", [context["summary"], task["task_id"], task.get("claim_id")])
            conn.execute("update worker_processes set status='stale_blocked', stopped_at=now(), exit_code=1 where task_id=%s and worker_id=%s and status in ('supervisor_spawned','running')", [task["task_id"], task.get("worker_id")])
        elif int(task.get("attempt") or 0) < int(task.get("max_retries") or DEFAULT_MAX_RETRIES):
            conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
            conn.execute("update task_attempts set status='failed', finished_at=now(), bounded_logs=%s where task_id=%s and claim_id=%s and status in ('claimed','running')", [context["summary"], task["task_id"], task.get("claim_id")])
            conn.execute("update worker_processes set status='stale_requeued', stopped_at=now(), exit_code=1 where task_id=%s and worker_id=%s and status in ('supervisor_spawned','running')", [task["task_id"], task.get("worker_id")])
        else:
            conn.execute("update tasks set status='blocked', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(context), task["task_id"]])
            conn.execute("update task_attempts set status='blocked', finished_at=now(), bounded_logs=%s where task_id=%s and claim_id=%s and status in ('claimed','running')", [context["summary"], task["task_id"], task.get("claim_id")])
            conn.execute("update worker_processes set status='stale_blocked', stopped_at=now(), exit_code=1 where task_id=%s and worker_id=%s and status in ('supervisor_spawned','running')", [task["task_id"], task.get("worker_id")])


def poll_once():
    with connect() as conn:
        conn.execute("insert into scheduler_state(scheduler_id, status, last_poll_at, heartbeat_at, global_concurrency, role_concurrency, metadata, updated_at) values ('agent-orchestrator','running',now(),now(),%s,%s::jsonb,%s::jsonb,now()) on conflict (scheduler_id) do update set status='running', last_poll_at=now(), heartbeat_at=now(), global_concurrency=excluded.global_concurrency, role_concurrency=excluded.role_concurrency, metadata=excluded.metadata, updated_at=now()", [GLOBAL_CONCURRENCY, json.dumps(ROLE_CONCURRENCY), json.dumps({"poll_seconds": POLL_SECONDS, "implementation": "python", "source_of_truth": "postgres", "max_spawn_per_poll": MAX_SPAWN_PER_POLL})])
        reap_stale(conn)
        total, roles = active_counts(conn)
        capacity = max(0, GLOBAL_CONCURRENCY - total)
        spawned = []
        if capacity:
            tasks = fair_ready_tasks(conn, min(MAX_SPAWN_PER_POLL, capacity))
            for task in tasks:
                role = task["role"]
                if roles.get(role, 0) >= int(ROLE_CONCURRENCY.get(role, 1)):
                    continue
                result = spawn_worker(conn, dict(task))
                if result:
                    spawned.append(result)
                    roles[role] = roles.get(role, 0) + 1
                    total += 1
                    if len(spawned) >= MAX_SPAWN_PER_POLL or total >= GLOBAL_CONCURRENCY:
                        break
        conn.commit()
        return spawned


def main():
    (RUNTIME / "scheduler" / "logs").mkdir(parents=True, exist_ok=True)
    log = RUNTIME / "scheduler" / "logs" / "agent-orchestrator-python.log"
    once = "--once" in sys.argv
    while True:
        try:
            spawned = poll_once()
            log.write_text(log.read_text(encoding="utf-8") + f"[scheduler_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} spawned={len(spawned)}\n" if log.exists() else f"[scheduler_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} spawned={len(spawned)}\n", encoding="utf-8")
        except Exception as error:
            with log.open("a", encoding="utf-8") as handle:
                handle.write(f"[scheduler_python] {time.strftime('%Y-%m-%dT%H:%M:%S')} error={error}\n")
        if once:
            break
        wait_for_scheduler_wakeup(POLL_SECONDS)


if __name__ == "__main__":
    main()
