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
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

from runtime_paths import ROOT, run_runtime_root, service_runtime_root, safe_name


RUNTIME = service_runtime_root()
PROMPT_DIR = RUNTIME / "scheduler" / "prompts"
PROJECT_REGISTRY = RUNTIME / "project-registry.json"
POSTGRES_URL = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
POSTGRES_CONNECT_TIMEOUT_SECONDS = int(os.environ.get("CODEFACTORY_PG_CONNECT_TIMEOUT_SECONDS") or "5")
POLL_SECONDS = int(os.environ.get("CODEFACTORY_PY_SCHEDULER_POLL_SECONDS") or os.environ.get("CODEFACTORY_SCHEDULER_POLL_SECONDS") or "30")


def constrained_int_env(name, default, maximum):
    value = int(os.environ.get(name) or str(default))
    if os.environ.get("CODEFACTORY_ALLOW_EXTERNAL_SCHEDULER_CONCURRENCY") == "1":
        return value
    return min(value, maximum)


GLOBAL_CONCURRENCY = constrained_int_env("CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY", 100, 100)
MAX_SPAWN_PER_POLL = constrained_int_env("CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL", GLOBAL_CONCURRENCY, 100)
DEFAULT_MAX_RETRIES = int(os.environ.get("CODEFACTORY_SCHEDULER_DEFAULT_MAX_RETRIES") or "10")

ROLE_CONCURRENCY = {
    "primary-planner": 100,
    "principal-product-owner": 100,
    "principal-planner": 100,
    "principal-engineer": 100,
    "pir-initiator": 100,
    "product-owner": 100,
    "staff-engineer": 100,
    "developer": 100,
    "code-reviewer": 100,
    "tester": 100,
    "ui-tester": 100,
    "security-reviewer": 100,
    "database-reviewer": 100,
    "integration-agent": 100,
    "release-agent": 100,
    "runtime-maintainer": 100,
}
try:
    configured_role_concurrency = json.loads(os.environ.get("CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY") or "{}")
    if os.environ.get("CODEFACTORY_ALLOW_EXTERNAL_SCHEDULER_CONCURRENCY") == "1":
        ROLE_CONCURRENCY.update(configured_role_concurrency)
    else:
        ROLE_CONCURRENCY.update({role: min(int(value), 100) for role, value in configured_role_concurrency.items()})
except Exception:
    pass
ROLE_CONCURRENCY["principal-product-owner"] = min(int(ROLE_CONCURRENCY.get("principal-product-owner", 100)), 100)

NEXT_ROLE_BY_ROLE = {
    "primary-planner": "principal-product-owner",
    "principal-product-owner": "principal-planner",
    "principal-planner": "principal-engineer",
    "principal-engineer": "pir-initiator or staff-engineer, depending on the approved technical stage",
    "pir-initiator": "product-owner",
    "product-owner": "staff-engineer, principal-product-owner, principal-engineer, or visioner only when allowed by the route contract",
    "staff-engineer": "developer, code-reviewer, product-owner, or principal-engineer only when allowed by the route contract",
    "developer": "staff-engineer, code-reviewer, tester, or ui-tester only when allowed by the route contract",
    "code-reviewer": "developer or staff-engineer",
    "tester": "developer, ui-tester, product-owner, or test-lead",
    "ui-tester": "developer, product-owner, or test-lead",
}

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
    ("code-reviewer", "code_review"): ".agent-runtime/current/engineering/{pii_id}-code-review.md",
    ("tester", "functional_test"): ".agent-runtime/current/tests/{pii_id}-functional-test.md",
    ("ui-tester", "ui_ux_test"): ".agent-runtime/current/tests/{pii_id}-ui-ux-test.md",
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
    guidance = f"The substantive artifact must live under the task-owned canonical role path for this active PII/stage. For this task use exactly: {expected}."
    if task.get("role") == "primary-planner":
        guidance += " Primary-planner artifact contract: terminal_artifact and artifacts_created must include exactly this canonical planning brief as the substantive role artifact. Do not use a run-specific planning filename. In the worker-outbox handoff artifacts list, include only artifacts that already exist in the selected folder; if a read_scope or source path such as a PII README is missing, cite it only in assumptions, risks, or blocker details, never as a handoff artifact. If required source files are missing, either continue from available intake with a reversible assumption or write a type=blocker worker-outbox; do not produce a handoff that declares missing artifacts."
    return guidance


def principal_review_verdict_instructions(task):
    if task.get("role") != "principal-engineer":
        return []
    if task.get("workflow_stage") != "team_lld" or task.get("next_workflow_stage") != "principal_technical_review":
        return []
    return [
        "Principal technical review is a bounded verdict task, not open-ended architecture discovery.",
        "Read only the handoff packet, the parent LLD, and the cited requirement/source files needed to check the four acceptance criteria; do not keep expanding context after those criteria can be judged.",
        "Before reading optional context, draft .agent-runtime/current/engineering/pii-01-principal-review.md with sections Verdict, Evidence Checked, Findings, Required Changes, and Next Route; update it as needed.",
        "Principal technical review gate: the worker-outbox JSON must include verdict exactly one of approved, rejected, changes_required, or blocked.",
        "Do not imply approval in summary text; put the explicit verdict in the top-level verdict field.",
        "Use verdict=approved only when handing off approved developer-ready work to the next valid owner with route_only=false and preserved developer constraints.",
        "Use verdict=changes_required or rejected when returning technical changes; use verdict=blocked only for a real blocker.",
        "If you cannot complete the review within the bounded context, write verdict=blocked with a type=blocker worker-outbox instead of continuing to read more files.",
    ]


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
    outbox_path = f".agent-runtime/current/worker-outbox/{safe_task_id}.json"
    startup_receipt_path = f".agent-runtime/current/sessions/{safe_task_id}/{task['role']}.startup.json"
    metadata = task.get("metadata") or {}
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
            f"worker_outbox_path: {outbox_path}",
            f"next_role_hint: {next_role_hint(task)}",
            f"task_packet: {json.dumps(task_packet)}",
            "Do not read application source, do not plan, do not call runtime/orchestration tools.",
            "Immediately write exactly one worker-outbox JSON with type=handoff, next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true.",
            "Finish after worker_outbox_path exists. The supervisor will mutate PostgreSQL and launch the receiver.",
        ])
    developer_retry_instructions = []
    if developer_terminal_retry:
        developer_retry_instructions = [
            "Developer terminal-recovery mode is evidence-first, not broad implementation mode. The previous worker already changed files; your job is to inspect that partial state, validate or finish the smallest compile/evidence gap, then write the terminal implementation result and worker-outbox.",
            "Developer terminal-recovery hard stop: do not expand the design, do not re-read the whole service, and do not add new framework/build tooling. If more than ten tool calls are needed before writing the worker-outbox, stop and write a type=blocker outbox with the exact remaining gap.",
            "Developer terminal-recovery clean-exit guard: after every validation command or code edit, either immediately write/update .agent-runtime/current/developer/pii-01-implementation-result.md and worker_outbox_path, or write a type=blocker worker-outbox with the exact next compile/test error. Do not continue to another assistant turn with only a narrative plan.",
            "Developer terminal-recovery order: 1) read handoff_packet_path, 2) read terminal_artifact_from_parent, 3) read existing .agent-runtime/current/developer/pii-01-implementation-result.md if present, 4) inspect current projects/eligibility-service diff/status, 5) run only declared execute_scope validation when the declared entrypoint exists, 6) write .agent-runtime/current/developer/pii-01-implementation-result.md, 7) write worker_outbox_path.",
            "Developer terminal-recovery after validation failure: fix only one direct compile/test error if it is in edit_scope and obvious from the validation output; then rerun that validation once and write the implementation receipt plus worker-outbox. If another failure remains, write a blocker outbox instead of continuing broad repair.",
            "Developer retry mode: prior attempts produced tool activity but no implementation terminal artifact or worker-outbox. Do not diagnose the local implementation model as failed solely from elapsed time or content:null; tools are available and must be used directly.",
            "Developer retry changed strategy: after reading the handoff packet and developer-ready packet, immediately create or update .agent-runtime/current/developer/pii-01-implementation-result.md as a live implementation receipt before broad exploration. Keep it current with files changed, validation attempted, blockers, and remaining work.",
            "Developer retry changed strategy: inspect only the smallest set of eligibility-service files needed to complete or verify PII-01. Do not launch native /task delegation, do not perform broad recursive exploration, and do not spend the retry only reading files.",
            "Developer retry narrowed validation rule: use only the task execute_scope validation commands from the declared workdir. Do not generate Gradle wrappers, do not call global Gradle through cmd or powershell, and do not invent alternate validation entrypoints. If the declared validation entrypoint is missing, update the implementation receipt and write a type=blocker worker-outbox immediately with that concrete cause.",
            "Developer retry stall guard: after the startup receipt and live implementation receipt exist, every further step must either change an in-scope project file, run an allowed validation command, or update the worker-outbox. Do not end a model turn with only an intent to run a command; if the next command cannot be issued safely, write the blocker outbox now.",
            f"Developer retry changed strategy: before exit, write {outbox_path} with type=handoff to staff-engineer if implementation evidence exists, or type=blocker with concrete root cause if blocked. The outbox must name .agent-runtime/current/developer/pii-01-implementation-result.md as terminal_artifact when implementation evidence exists.",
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
        f"task_packet: {json.dumps(task_packet)}",
        *developer_retry_instructions,
        "Mandatory first action after reading this prompt: confirm the active persona equals role/delegate_role in startup_receipt_path JSON before any directory reads, source reads, analysis, planning, or tool calls.",
        "If handoff_packet_path is present, read that exact project-relative file next. Then read terminal_artifact_from_parent. If either file is missing or inconsistent, write a type=blocker worker-outbox and stop; do not continue from memory or search guesses.",
        f"Write exactly one worker-outbox JSON artifact at {outbox_path} before exit. Do not reuse, edit, rename, or infer from any other worker-outbox file.",
        "The worker-outbox JSON must include role, type=handoff to continue to the next role, type=result only for true terminal product/mission closure evidence, or type=blocker for a safe stop.",
        "For type=handoff include next_role, workflow_stage, next_workflow_stage, summary, required_action, acceptance_criteria, read_scope, edit_scope, execute_scope, artifacts, and spawn_required:true unless this is a parent-return handoff.",
        "If role=staff-engineer and next_role=developer, the worker-outbox JSON itself must include implementation_model, validation, edit_scope, and expected developer artifacts/required outputs; do not rely only on the terminal artifact for those words.",
        "Substantive role artifact gate: because this is not the initial Visioner route-only task, your worker-outbox will be rejected unless route_only=false and you create a separate substantive artifact outside worker-outbox.",
        canonical_artifact_guidance(task),
        "Your worker-outbox must include inputs_read, artifacts_created, source_citations, role_decisions, implementation_target when implementation or developer work is involved, and terminal_artifact. terminal_artifact must point to the separate substantive artifact, not to the worker-outbox JSON itself.",
        "Planning/product/engineering/developer roles must cite .agent-runtime/current/intake/requirement-source-index.md and actual requirement or project sources such as Mortgage Rules and Pricing Engine.md, Mortgage Dynamic Pricing PII Plans.md, world-class-pricing-engine/, or projects/.",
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


def windows_creationflags():
    if os.name != "nt":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)


def spawn_worker(conn, task):
    safe_task_id = safe_artifact_stem(task["task_id"])
    worker_id = safe_name(f"worker-{safe_task_id}-{uuid.uuid4()}")
    claim_id = safe_name(f"claim-{safe_task_id}-{uuid.uuid4()}")
    reserved = conn.execute("update tasks set status='claimed', claim_id=%s, worker_id=%s, spawned_at=coalesce(spawned_at, now()), updated_at=now() where task_id=%s and role=%s and status in ('ready','retrying') and claim_id is null and attempt < max_retries and not exists (select 1 from worker_processes wp where wp.task_id=tasks.task_id and wp.status in ('supervisor_spawned','running')) returning *", [claim_id, worker_id, task["task_id"], task["role"]]).fetchone()
    if not reserved:
        return None
    task = dict(reserved)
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
    conn.execute("insert into worker_processes(worker_id, run_id, task_id, role, selected_folder, command, status, metadata) values (%s,%s,%s,%s,%s,%s::jsonb,'supervisor_spawned',%s::jsonb) on conflict (worker_id) do update set status='supervisor_spawned', metadata=excluded.metadata", [worker_id, task["run_id"], task["task_id"], task["role"], task["selected_folder"], json.dumps(argv), json.dumps({"heartbeat_owner": "worker_supervisor_python", "supervisor_pid": None, "prompt_path": prompt_relative, "prompt_file": str(prompt_path), "resolved_selected_folder": str(worker_cwd), "runtime_root": str(task_runtime), "visioner_task_id": task.get("visioner_task_id"), "iteration": task.get("iteration") or 1})])
    env = {**os.environ, "CODEFACTORY_SELECTED_FOLDER": str(worker_cwd), "CODEFACTORY_RUN_ID": task["run_id"]}
    if retry_model_override:
        env["CODEFACTORY_WORKER_MODEL_OVERRIDE"] = retry_model_override
    proc = subprocess.Popen(argv, cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, creationflags=windows_creationflags(), close_fds=True)
    conn.execute("update worker_processes set pid=%s, heartbeat_at=now() where worker_id=%s", [proc.pid, worker_id])
    return {"worker_id": worker_id, "task_id": task["task_id"], "role": task["role"], "pid": proc.pid}


def reap_stale(conn):
    conn.execute("update task_locks set status='stale' where status='active' and coalesce(lease_expires_at, now() - interval '1 second') <= now()")
    rows = conn.execute("select * from tasks where (status in ('claimed','running') and lease_expires_at is not null and lease_expires_at < now()) or (status='claimed' and lease_expires_at is null and updated_at < now() - interval '60 seconds')").fetchall()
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
            tasks = conn.execute("select * from tasks where status in ('ready','retrying') and spawn_required=true order by created_at limit %s", [min(MAX_SPAWN_PER_POLL, capacity)]).fetchall()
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
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
