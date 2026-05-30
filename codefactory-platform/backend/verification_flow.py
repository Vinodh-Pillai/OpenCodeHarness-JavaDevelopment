import json
import uuid

from runtime_paths import safe_name


SUPPORTED_FANIN_POLICIES = {"all_required_pass_optional_high_severity_blocks", "all_required_pass", "manual_fanin_required"}
DEFAULT_FANIN_POLICY = "all_required_pass_optional_high_severity_blocks"


def json_value(value, fallback=None):
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return fallback
    return fallback


def dedupe_strings(values):
    result = []
    for value in values or []:
        text = str(value or "").strip()
        if text and text not in result:
            result.append(text)
    return result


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


def normalize_verifier_verdict(value):
    raw = str(value or "pass").strip().lower()
    if raw in {"done", "approved", "passed", "pass", "success", "succeeded"}:
        return "pass"
    if raw in {"blocked", "cancelled", "canceled"}:
        return "blocked"
    if raw in {"review", "changes_required", "rejected", "failed", "fail", "failure"}:
        return "changes_required"
    return raw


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


def verifier_units_for_role(plan, role):
    units = []
    if not isinstance(plan, dict):
        return units
    for key in ("review_units", "test_units", "ui_units", "integration_units", "database_units", "security_units", "release_units"):
        for unit in plan.get(key) or []:
            if isinstance(unit, dict) and unit.get("role") == role:
                units.append(unit)
    return units


def developer_verification_plan_from_metadata(task_or_claim, payload):
    metadata = json_value((task_or_claim or {}).get("metadata"), {}) or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    plan = payload_metadata.get("verification_plan") or payload_metadata.get("verification") or payload_metadata.get("verificationPlan") or metadata.get("verification_plan") or metadata.get("verification") or metadata.get("verificationPlan")
    return plan if isinstance(plan, dict) else None


def verification_plan_from_enqueue_body(body, metadata=None):
    metadata = metadata if isinstance(metadata, dict) else {}
    plan = body.get("verification_plan") or body.get("verification") or body.get("verificationPlan") or metadata.get("verification_plan") or metadata.get("verification") or metadata.get("verificationPlan")
    return plan if isinstance(plan, dict) else None


def require_developer_completion_verification_plan(task_or_claim, body, status_value):
    role = (task_or_claim or {}).get("role") or body.get("role")
    if role == "developer" and status_value in {"completed", "done"} and not developer_verification_plan_from_metadata(task_or_claim, body):
        raise RuntimeError("developer completion requires verification_plan before implementation can advance to verification or closed")


def require_developer_handoff_verification_plan(body, metadata, role):
    task_category = metadata.get("task_category") or body.get("task_category")
    terminal_handoff = (
        body.get("from_agent") == "developer"
        and body.get("to_agent") in {"staff-engineer", "code-reviewer", "tester", "ui-tester"}
        and (body.get("workflow_stage") == "implementation" or body.get("next_workflow_stage") in {"staff_implementation_review", "code_review", "functional_test", "ui_ux_test"})
    )
    developer_implementation_task = role == "developer" and task_category == "implementation" and body.get("next_workflow_stage") in {"staff_implementation_review", "code_review", "functional_test", "ui_ux_test"}
    if (terminal_handoff or developer_implementation_task) and not verification_plan_from_enqueue_body(body, metadata):
        raise RuntimeError("developer implementation terminal handoff requires verification_plan")


def require_developer_handoff_fanin_gate(conn, body, metadata, role):
    if role != "developer" and body.get("from_agent") != "developer":
        return None
    if body.get("spawn_required") is False:
        return None
    next_role = body.get("to_agent") or body.get("next_role") or role
    if next_role not in {"staff-engineer", "code-reviewer", "tester", "ui-tester"}:
        return None
    plan = verification_plan_from_enqueue_body(body, metadata)
    if not plan:
        return None
    run_id = body.get("run_id") or metadata.get("run_id") or plan.get("run_id")
    slice_id = plan.get("slice_id") or metadata.get("slice_id") or metadata.get("slice") or body.get("parent_task_id") or body.get("task_id")
    cohort_id = plan.get("cohort_id") or metadata.get("verification_cohort_id") or metadata.get("cohort_id") or (f"verify-{run_id}-{slice_id}" if run_id and slice_id else None)
    if not cohort_id:
        raise RuntimeError("developer implementation terminal handoff cannot derive verification cohort_id")
    fanin = conn.execute("select verdict from verification_fanin_receipts where cohort_id=%s and verdict='pass' limit 1", [cohort_id]).fetchone()
    if fanin:
        return {"cohort_id": cohort_id, "fanin_passed": True}
    metadata["developer_handoff_gated_until_fanin"] = True
    metadata["verification_cohort_id"] = cohort_id
    return {"cohort_id": cohort_id, "fanin_passed": False}


def fanout_verification_from_completion(conn, source, payload, selected_folder=None, source_label="verification_flow", notify=None, strict=False):
    role = source.get("role")
    status = payload.get("status") or "done"
    if role != "developer" or status not in {"completed", "done"}:
        return None
    plan = developer_verification_plan_from_metadata(source, payload)
    if not plan:
        return None
    metadata = json_value(source.get("metadata"), {}) or {}
    payload_metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    merged_metadata = {**metadata, **payload_metadata}
    task_id = source.get("task_id")
    run_id = plan.get("run_id") or merged_metadata.get("run_id") or source.get("run_id")
    slice_id = plan.get("slice_id") or merged_metadata.get("slice_id") or merged_metadata.get("slice") or task_id
    cohort_id = plan.get("cohort_id") or merged_metadata.get("verification_cohort_id") or merged_metadata.get("cohort_id") or f"verify-{run_id}-{slice_id}"
    required = dedupe_strings(plan.get("required_verifiers") or merged_metadata.get("required_verifiers") or verifier_roles_from_plan(plan))
    optional = dedupe_strings(plan.get("optional_verifiers") or plan.get("conditional_verifiers") or merged_metadata.get("conditional_verifiers"))
    if not run_id or not cohort_id or not required:
        if strict:
            raise RuntimeError("developer verification_plan must include run_id/cohort_id context and at least one verifier role")
        return None
    existing = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
    if existing and json_value(existing.get("fanout_task_ids"), []):
        return {"cohort_id": cohort_id, "fanout_task_ids": json_value(existing.get("fanout_task_ids"), []) or [], "already_fanned_out": True}
    cohort_metadata = {"slice_id": slice_id, "source": "developer_completion", "fanout_source": source_label, "verification_plan": plan, **{key: value for key, value in merged_metadata.items() if key in {"dag_id", "pii_id", "work_unit_id"}}}
    fanin_policy = normalize_fanin_policy(plan.get("fanin_policy") or merged_metadata.get("fanin_policy"))
    conn.execute("insert into verification_cohorts(cohort_id, run_id, source_task_id, status, required_verifiers, optional_verifiers, conditional_verifiers, fanin_policy, metadata) values (%s,%s,%s,'pending',%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb) on conflict (cohort_id) do update set required_verifiers=excluded.required_verifiers, optional_verifiers=excluded.optional_verifiers, conditional_verifiers=excluded.conditional_verifiers, fanin_policy=excluded.fanin_policy, metadata=verification_cohorts.metadata || excluded.metadata, updated_at=now()", [cohort_id, run_id, task_id, json.dumps(required), json.dumps(optional), json.dumps(plan.get("conditional_verifiers") or optional), fanin_policy, json.dumps(cohort_metadata)])
    fanout_task_ids = []
    for verifier_role in required:
        verifier_task_id = f"{task_id}-verify-{safe_name(verifier_role)}"
        verifier_metadata = {"source_of_truth": "postgres", "task_category": "verification", "verification_cohort_id": cohort_id, "source_task_id": task_id, "slice_id": slice_id, "verification_plan": plan, "verification_units": verifier_units_for_role(plan, verifier_role)}
        required_action = f"Verify developer completion for source task {task_id} in cohort {cohort_id}; record verifier receipt for role {verifier_role}."
        acceptance = plan.get("acceptance_criteria") or plan.get("closure_requirements") or [f"Given developer completion {task_id} when {verifier_role} verification finishes then a verifier receipt is recorded for cohort {cohort_id}."]
        conn.execute("insert into tasks(task_id, run_id, parent_task_id, visioner_task_id, iteration, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata, spawn_required) values (%s,%s,%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb,true) on conflict (task_id) do update set status='ready', parent_task_id=excluded.parent_task_id, role=excluded.role, required_action=excluded.required_action, acceptance_criteria=excluded.acceptance_criteria, metadata=excluded.metadata, updated_at=now()", [verifier_task_id, run_id, task_id, source.get("visioner_task_id"), source.get("iteration") or 1, verifier_role, selected_folder or source.get("selected_folder"), "implementation", "verification_fanin", json.dumps(plan.get("read_scope") or []), json.dumps([]), json.dumps(plan.get("execute_scope") or []), required_action, json.dumps(acceptance), int(plan.get("max_retries") or 3), json.dumps(verifier_metadata)])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'verification_task_enqueued',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, verifier_task_id, json.dumps({"cohort_id": cohort_id, "source_task_id": task_id, "role": verifier_role, "source": source_label})])
        if notify:
            notify(conn, "verification_task_enqueued", verifier_task_id, verifier_role)
        fanout_task_ids.append(verifier_task_id)
    conn.execute("update verification_cohorts set status='fanout_pending', fanout_task_ids=%s::jsonb, updated_at=now() where cohort_id=%s", [json.dumps(fanout_task_ids), cohort_id])
    conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'verification_cohort_fanned_out',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, task_id, json.dumps({"cohort_id": cohort_id, "fanout_task_ids": fanout_task_ids, "source": source_label})])
    return {"cohort_id": cohort_id, "fanout_task_ids": fanout_task_ids, "already_fanned_out": False}


def has_high_severity_finding(findings):
    for finding in findings or []:
        if isinstance(finding, dict) and str(finding.get("severity") or "").lower() in {"critical", "high", "blocker"}:
            return True
    return False


def defect_findings_from_receipts(receipts):
    defects = []
    for receipt in receipts:
        verdict = normalize_verifier_verdict(receipt.get("verdict"))
        findings = json_value(receipt.get("findings"), []) or []
        if verdict in {"blocked", "changes_required"} and not findings:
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


def fanin_verification_cohort_with_conn(conn, body, require_complete=False, source="verification_flow"):
    cohort_id = body.get("cohort_id")
    if not cohort_id:
        raise RuntimeError("cohort_id is required")
    cohort = conn.execute("select * from verification_cohorts where cohort_id=%s", [cohort_id]).fetchone()
    if not cohort:
        raise RuntimeError("verification cohort not found")
    receipts = conn.execute("select * from verifier_receipts where cohort_id=%s", [cohort_id]).fetchall()
    required = json_value(cohort.get("required_verifiers"), []) or []
    optional = json_value(cohort.get("optional_verifiers"), []) or json_value(cohort.get("conditional_verifiers"), []) or []
    receipt_roles = {row["role"] for row in receipts}
    missing = [role for role in required if role not in receipt_roles]
    fanin_policy = normalize_fanin_policy(cohort.get("fanin_policy"))
    if require_complete and (missing or fanin_policy == "manual_fanin_required"):
        return None
    required_receipts = [row for row in receipts if row["role"] in required]
    optional_receipts = [row for row in receipts if row["role"] in optional]
    required_verdicts = [normalize_verifier_verdict(row["verdict"]) for row in required_receipts]
    optional_high_blockers = [] if fanin_policy == "all_required_pass" else [row for row in optional_receipts if normalize_verifier_verdict(row["verdict"]) == "blocked" or has_high_severity_finding(json_value(row.get("findings"), []) or [])]
    verdict = "blocked" if missing or any(v == "blocked" for v in required_verdicts) or optional_high_blockers else "changes_required" if any(v == "changes_required" for v in required_verdicts) else "pass"
    fanin_id = body.get("fanin_id") or f"fanin-{cohort_id}"
    defects = defect_findings_from_receipts([row for row in receipts if normalize_verifier_verdict(row["verdict"]) != "pass"] + optional_high_blockers)
    defect_packet = write_verification_defect_packet(conn, cohort, fanin_id, defects) if defects else None
    metadata = {**(body.get("metadata") or {}), "source": source, "fanin_policy": fanin_policy, "source_task_transition_ready": verdict == "pass" and not missing, "defect_packet_id": defect_packet.get("packet_id") if defect_packet else None}
    blocking_findings = {"missing_required_verifiers": missing, "optional_high_severity_blockers": [row["receipt_id"] for row in optional_high_blockers]}
    row = conn.execute("insert into verification_fanin_receipts(fanin_id, cohort_id, run_id, source_task_id, verdict, verifier_receipts, blocking_findings, merged_fix_packet, closure_recommendation, metadata) values (%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s,%s,%s::jsonb) on conflict (fanin_id) do update set verdict=excluded.verdict, verifier_receipts=excluded.verifier_receipts, blocking_findings=excluded.blocking_findings, merged_fix_packet=excluded.merged_fix_packet, closure_recommendation=excluded.closure_recommendation, metadata=verification_fanin_receipts.metadata || excluded.metadata returning *", [fanin_id, cohort_id, cohort["run_id"], cohort["source_task_id"], verdict, json.dumps([row["receipt_id"] for row in receipts]), json.dumps(blocking_findings), body.get("merged_fix_packet") or (defect_packet.get("packet_id") if defect_packet else None), body.get("closure_recommendation"), json.dumps(metadata)]).fetchone()
    conn.execute("update verification_cohorts set status=%s, updated_at=now() where cohort_id=%s", [verdict, cohort_id])
    return {**dict(row), "defect_packet": defect_packet}


def auto_fanin_verification_cohort(conn, cohort_id, source="verification_flow"):
    return fanin_verification_cohort_with_conn(conn, {"cohort_id": cohort_id, "metadata": {"auto_fanin": True}}, require_complete=True, source=source)
