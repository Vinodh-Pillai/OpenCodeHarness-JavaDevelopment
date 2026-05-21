import json
import os
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import psycopg
from psycopg.rows import dict_row


ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "project" / ".agent-runtime" / "current"
DASHBOARD = RUNTIME / "dashboard" / "task-matrix.json"
LOG_DIR = RUNTIME / "scheduler" / "logs"
SCHEMA = ROOT / "codefactory-platform" / "backend" / "schema.sql"
CLAIMABLE_STATUSES = {"ready", "retrying"}


ALLOWED_HANDOFFS = {
    "visioner": ["primary-planner"],
    "primary-planner": ["principal-product-owner"],
    "principal-product-owner": ["principal-planner"],
    "principal-planner": ["principal-engineer"],
    "principal-engineer": ["principal-planner", "pir-initiator", "staff-engineer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent"],
    "pir-initiator": ["product-owner", "runtime-maintainer"],
    "product-owner": ["staff-engineer", "principal-product-owner", "principal-engineer"],
    "staff-engineer": ["product-owner", "principal-engineer", "developer", "code-reviewer"],
    "developer": ["staff-engineer", "code-reviewer", "tester", "ui-tester"],
    "code-reviewer": ["developer", "staff-engineer"],
    "tester": ["developer", "ui-tester", "product-owner", "test-lead"],
    "ui-tester": ["developer", "product-owner", "test-lead"],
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


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")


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


def tail_text(path, limit=40000):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return ""
    return text[-limit:]


def mirror_dashboard(conn):
    tasks = rows(conn.execute("select task_id, run_id, parent_task_id, role as owner_role, status, selected_folder, workflow_stage, next_workflow_stage, retry_count from (select *, attempt as retry_count from tasks) t order by updated_at desc limit 500"))
    body = {"source_of_truth": "postgres", "sync_status": "synced", "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "tasks": tasks}
    write_json(DASHBOARD, body)
    return body


def session_artifact_path(task_id, role):
    return RUNTIME / "sessions" / task_id / f"{role}.json"


def write_session_artifact(task):
    path = session_artifact_path(task["task_id"], task["role"])
    write_json(path, {
        "task_id": task["task_id"],
        "run_id": task.get("run_id"),
        "role": task["role"],
        "selected_folder": task.get("selected_folder", "."),
        "status": "running",
        "claim_id": task.get("claim_id"),
        "worker_id": task.get("worker_id"),
        "session_id": task.get("session_id"),
        "attempt": task.get("attempt", 0),
        "started_at": str(task.get("started_at")),
        "db_backed": True,
        "next_handoff": "record result, handoff, blocker, or failure through runtime APIs"
    })
    return str(path.relative_to(ROOT)).replace("\\", "/")


def load_sessions(conn):
    sessions = rows(conn.execute("select task_id, run_id, role, selected_folder, status, claim_id, worker_id, session_id, attempt, started_at, updated_at from tasks where session_id is not null order by updated_at desc limit 500"))
    for item in sessions:
        item["artifact_path"] = str(session_artifact_path(item["task_id"], item["role"]).relative_to(ROOT)).replace("\\", "/")
    return sessions


def append_outbox(event):
    event_id = event.get("event_id") or f"evt-{uuid.uuid4()}"
    body = {**event, "event_id": event_id}
    with connect() as conn:
        conn.execute("insert into runtime_outbox_events(event_id, run_id, task_id, event_type, payload, status, persisted_at) values (%s,%s,%s,%s,%s::jsonb,'queued',now()) on conflict (event_id) do update set payload=excluded.payload, persisted_at=now()", [event_id, body.get("run_id"), body.get("task_id"), body.get("event_type", "runtime_outbox"), json.dumps(body)])
        mirror_dashboard(conn)
    return body


def enqueue_task(body):
    run_id = body.get("run_id") or "local-run"
    task_id = body["task_id"]
    role = body.get("role") or body.get("to_agent") or body.get("agent_role")
    with connect() as conn:
        conn.execute("insert into runs(run_id, selected_folder, status, metadata) values (%s,%s,'active',%s::jsonb) on conflict (run_id) do update set resumed_at=now(), selected_folder=excluded.selected_folder", [run_id, body.get("selected_folder", "."), json.dumps(body.get("run_metadata", {}))])
        metadata = {**(body.get("metadata", {}) or {}), "source_of_truth": "postgres", "action_bias": {"execute_now": True, "enqueue_independent_tasks_immediately": True, "do_not_wait_for_full_plan": True}}
        task = conn.execute("insert into tasks(task_id, run_id, parent_task_id, role, selected_folder, status, workflow_stage, next_workflow_stage, read_scope, edit_scope, execute_scope, required_action, acceptance_criteria, max_retries, metadata) values (%s,%s,%s,%s,%s,'ready',%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s::jsonb,%s,%s::jsonb) on conflict (task_id) do update set status='ready', role=excluded.role, selected_folder=excluded.selected_folder, required_action=excluded.required_action, acceptance_criteria=excluded.acceptance_criteria, metadata=excluded.metadata, updated_at=now() returning *", [task_id, run_id, body.get("parent_task_id"), role, body.get("selected_folder", "."), body.get("workflow_stage"), body.get("next_workflow_stage"), json.dumps(body.get("read_scope", [])), json.dumps(body.get("edit_scope", [])), json.dumps(body.get("execute_scope", [])), body.get("required_action", ""), json.dumps(body.get("acceptance_criteria", [])), int(body.get("max_retries", 2)), json.dumps(metadata)]).fetchone()
        if body.get("from_agent") and body.get("to_agent"):
            handoff_id = body.get("handoff_id") or f"handoff-{uuid.uuid4()}"
            conn.execute("insert into handoffs(handoff_id, run_id, task_id, from_agent, to_agent, lifecycle_status, workflow_stage, next_workflow_stage, payload) values (%s,%s,%s,%s,%s,'pending',%s,%s,%s::jsonb) on conflict (handoff_id) do update set payload=excluded.payload, lifecycle_status='pending'", [handoff_id, run_id, task_id, body["from_agent"], body["to_agent"], body.get("workflow_stage") or "unknown", body.get("next_workflow_stage") or "unknown", json.dumps(body)])
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_enqueued',%s::jsonb)", [f"evt-{uuid.uuid4()}", run_id, task_id, json.dumps({"role": role, "status": "ready"})])
        mirror_dashboard(conn)
        return dict(task)


def claim_task(body):
    claim_id = body.get("claim_id") or f"claim-{uuid.uuid4()}"
    worker_id = body.get("worker_id") or f"worker-{uuid.uuid4()}"
    session_id = body.get("session_id") or f"{body.get('agent_role')}-{int(time.time())}"
    lease = body.get("lease_expires_at")
    with connect() as conn:
        task = conn.execute("update tasks set status='running', claim_id=%s, worker_id=%s, session_id=%s, attempt=attempt+1, lease_expires_at=coalesce(%s::timestamptz, now()+interval '300 seconds'), heartbeat_at=now(), started_at=now(), updated_at=now() where task_id=%s and role=%s and status in ('ready','retrying') returning *", [claim_id, worker_id, session_id, lease, body["task_id"], body.get("agent_role")]).fetchone()
        if not task:
            return None, "task not found, role mismatch, or task is not claimable"
        conn.execute("insert into task_attempts(attempt_id, run_id, task_id, attempt, claim_id, worker_id, session_id, status, heartbeat_at, last_progress_at) values (%s,%s,%s,%s,%s,%s,%s,'running',now(),now()) on conflict (task_id, attempt) do update set heartbeat_at=now()", [f"{task['task_id']}-{task['attempt']}", task["run_id"], task["task_id"], task["attempt"], claim_id, worker_id, session_id])
        session_path = write_session_artifact(dict(task))
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_claimed_started',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"claim_id": claim_id, "worker_id": worker_id, "session_id": session_id, "attempt": task["attempt"], "session_artifact": session_path})])
        mirror_dashboard(conn)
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
        conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_terminal_result',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps({"status": status, "summary": body.get("summary", "")})])
        mirror_dashboard(conn)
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
            if int(task.get("attempt") or 0) < int(task.get("max_retries") or 2):
                conn.execute("update tasks set status='ready', claim_id=null, worker_id=null, session_id=null, lease_expires_at=null, metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{retry_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                requeued.append(task["task_id"])
            else:
                conn.execute("update tasks set status='blocked', metadata=jsonb_set(coalesce(metadata,'{}'::jsonb), '{blocked_context}', %s::jsonb), updated_at=now() where task_id=%s", [json.dumps(failure), task["task_id"]])
                blocked.append(task["task_id"])
            conn.execute("insert into task_events(event_id, run_id, task_id, event_type, payload) values (%s,%s,%s,'task_stale_recovered',%s::jsonb)", [f"evt-{uuid.uuid4()}", task["run_id"], task["task_id"], json.dumps(failure)])
        mirror_dashboard(conn)
        return {"requeued": requeued, "blocked": blocked}


def scheduler_view():
    with connect() as conn:
        workers = rows(conn.execute("select * from worker_processes order by started_at desc limit 500"))
        for worker in workers:
            metadata = to_json(worker.get("metadata")) or {}
            worker["stdout_log"] = metadata.get("stdout_log") or f"project/.agent-runtime/current/scheduler/logs/{worker.get('worker_id')}.stdout.log"
            worker["stderr_log"] = metadata.get("stderr_log") or f"project/.agent-runtime/current/scheduler/logs/{worker.get('worker_id')}.stderr.log"
        scheduler = rows(conn.execute("select * from scheduler_state order by updated_at desc limit 10"))
        return {
            "ok": True,
            "source_of_truth": "postgres",
            "scheduler_state": scheduler[0] if scheduler else {},
            "router_state": rows(conn.execute("select * from scheduler_state where scheduler_id='handoff-router' order by updated_at desc limit 1")),
            "runs": rows(conn.execute("select * from runs order by created_at desc limit 100")),
            "tasks": rows(conn.execute("select * from tasks order by updated_at desc limit 500")),
            "handoffs": rows(conn.execute("select * from handoffs order by created_at desc limit 500")),
            "attempts": rows(conn.execute("select * from task_attempts order by started_at desc limit 500")),
            "workers": workers,
            "sessions": load_sessions(conn),
            "events": rows(conn.execute("select * from task_events order by created_at desc limit 200")),
        }


def dashboard_html():
    return """<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>CodeFactory Sessions</title><style>body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#0f172a;color:#e2e8f0}header{padding:16px 20px;background:#111827;border-bottom:1px solid #334155}main{display:grid;grid-template-columns:360px 1fr;gap:16px;padding:16px}.card{background:#111827;border:1px solid #334155;border-radius:10px;padding:12px}.row{padding:10px;border-bottom:1px solid #1f2937;cursor:pointer}.row:hover{background:#1e293b}.muted{color:#94a3b8;font-size:12px}.pill{display:inline-block;border-radius:999px;padding:2px 8px;background:#334155;font-size:12px}pre{white-space:pre-wrap;word-break:break-word;background:#020617;border-radius:8px;padding:12px;min-height:320px;max-height:70vh;overflow:auto}button{background:#2563eb;color:white;border:0;border-radius:6px;padding:7px 10px}select{background:#020617;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px}@media(max-width:900px){main{grid-template-columns:1fr}}</style></head><body><header><strong>CodeFactory Sessions</strong> <span id=\"status\" class=\"muted\"></span></header><main><section class=\"card\"><button onclick=\"load()\">Refresh</button><h3>Agents / Workers</h3><div id=\"workers\"></div><h3>Sessions</h3><div id=\"sessions\"></div></section><section class=\"card\"><div><select id=\"stream\"><option value=\"stdout\">stdout</option><option value=\"stderr\">stderr</option></select> <span id=\"selected\" class=\"muted\">No worker selected</span></div><pre id=\"logs\"></pre></section></main><script>let selectedWorker=null;async function api(path){const res=await fetch(path);return await res.json()}function row(title,meta,onClick){const el=document.createElement('div');el.className='row';el.innerHTML=`<div>${title}</div><div class=\"muted\">${meta}</div>`;el.onclick=onClick;return el}async function showLogs(worker){selectedWorker=worker;document.getElementById('selected').textContent=worker.worker_id;const stream=document.getElementById('stream').value;const data=await api(`/api/logs?worker_id=${encodeURIComponent(worker.worker_id)}&stream=${stream}`);document.getElementById('logs').textContent=data.log||'(no log captured yet)'}document.getElementById('stream').onchange=()=>{if(selectedWorker)showLogs(selectedWorker)};async function load(){const data=await api('/api/scheduler');const router=data.router_state||{};document.getElementById('status').textContent=`${data.tasks.length} tasks, ${data.workers.length} workers, ${data.sessions.length} sessions, ${data.source_of_truth}`;const workers=document.getElementById('workers');workers.innerHTML='';data.workers.forEach(w=>workers.appendChild(row(`${w.role} <span class=\"pill\">${w.status}</span>`,`${w.task_id||''} / ${w.worker_id}`,()=>showLogs(w))));const sessions=document.getElementById('sessions');sessions.innerHTML='';data.sessions.forEach(s=>sessions.appendChild(row(`${s.role} <span class=\"pill\">${s.status}</span>`,`${s.task_id} / ${s.session_id||''}`,()=>{})))}load();setInterval(load,5000);</script></body></html>"""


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
        if not self._authorized():
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        if parsed.path == "/runtime/state":
            with connect() as conn:
                self._send(200, {"ok": True, "dashboard": mirror_dashboard(conn), "query": parse_qs(parsed.query)})
            return
        if parsed.path == "/tasks/ready":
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
        if parsed.path == "/api/sessions":
            with connect() as conn:
                self._send(200, {"ok": True, "sessions": load_sessions(conn)})
            return
        if parsed.path == "/api/logs":
            query = parse_qs(parsed.query)
            worker_id = query.get("worker_id", [""])[0]
            stream = query.get("stream", ["stdout"])[0]
            if stream not in {"stdout", "stderr"} or not worker_id:
                self._send(400, {"ok": False, "error": "worker_id and stream=stdout|stderr are required"})
                return
            path = LOG_DIR / f"{worker_id}.{stream}.log"
            self._send(200, {"ok": True, "worker_id": worker_id, "stream": stream, "path": str(path.relative_to(ROOT)).replace("\\", "/"), "log": tail_text(path)})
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
            self._send(202, {"ok": True, "queued": append_outbox(body), "write_mode": "postgres"})
            return
        if parsed.path == "/tasks/enqueue":
            event = {"event_type": "task_enqueue", "to_status": "ready", **body}
            status, validation = validate_orchestration(event)
            if status != 200:
                self._send(status, validation)
                return
            self._send(202, {"ok": True, "task": enqueue_task(body), "started": False, "source_of_truth": "postgres"})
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
