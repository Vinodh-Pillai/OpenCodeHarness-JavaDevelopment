import json
import os
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse


ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "project" / ".agent-runtime" / "current"
OUTBOX = RUNTIME / "outbox"
DASHBOARD = RUNTIME / "dashboard" / "task-matrix.json"
LOG_DIR = RUNTIME / "scheduler" / "logs"

ALLOWED_HANDOFFS = {
    "visioner": ["product-owner", "planner", "principal-planner", "runtime-maintainer", "interactive-agent"],
    "product-owner": ["planner", "architect", "tester", "ui-tester", "visioner"],
    "planner": ["architect", "developer", "tester", "runtime-maintainer", "principal-planner"],
    "principal-planner": ["planner", "architect", "developer", "tester", "runtime-maintainer", "visioner"],
    "architect": ["developer", "integration-agent", "security-reviewer", "database-reviewer", "principal-engineer", "planner"],
    "developer": ["tester", "code-reviewer", "architect"],
    "tester": ["test-lead", "code-reviewer", "developer", "product-owner"],
    "ui-tester": ["product-owner", "architect", "developer", "test-lead"],
    "e2e-runner": ["test-lead", "developer", "code-reviewer"],
    "test-lead": ["product-owner", "developer", "architect", "code-reviewer"],
    "code-reviewer": ["developer", "architect", "security-reviewer", "database-reviewer", "integration-agent", "product-owner"],
    "security-reviewer": ["architect", "developer", "principal-engineer", "code-reviewer"],
    "database-reviewer": ["architect", "developer", "principal-engineer", "code-reviewer"],
    "integration-agent": ["architect", "developer", "principal-engineer", "code-reviewer"],
    "release-agent": ["product-owner", "principal-engineer", "runtime-maintainer"],
    "principal-engineer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "security-reviewer", "database-reviewer", "integration-agent", "release-agent", "runtime-maintainer"],
    "runtime-maintainer": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "code-reviewer", "interactive-agent"],
    "interactive-agent": ["visioner", "product-owner", "planner", "architect", "developer", "tester", "runtime-maintainer"],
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
CLAIMABLE_STATUSES = {"ready", "retrying"}
TERMINAL_STATUSES = {"done", "blocked", "failed", "cancelled"}


def required_token():
    token = os.environ.get("CODEFACTORY_API_TOKEN")
    if not token:
        raise RuntimeError("CODEFACTORY_API_TOKEN is required")
    return token


def read_json(path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return fallback


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2), encoding="utf-8")


def deny(message, status=400):
    return status, {"ok": False, "error": message}


def validate_orchestration(event):
    event_type = event.get("event_type")
    if event_type in RECEIPT_REQUIRED_EVENTS and not event.get("orchestration_receipt"):
        return deny("orchestration_receipt is required for runtime event")

    actor = event.get("actor_role") or event.get("reviewer_role") or event.get("approver_role") or event.get("agent_role")
    from_role = event.get("from_role") or actor
    to_role = event.get("to_role") or from_role
    override = event.get("override_artifact")

    if from_role and to_role and not (override and from_role == "principal-engineer"):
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


def append_outbox(event):
    event_id = event.get("event_id") or f"evt-{uuid.uuid4()}"
    body = {**event, "event_id": event_id, "persisted_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    write_json(OUTBOX / f"{event_id}.json", body)
    dashboard = read_json(DASHBOARD, {"run_id": event.get("run_id", "unknown"), "source_of_truth": "postgres", "sync_status": "sync_pending", "tasks": []})
    dashboard["last_event_id"] = event_id
    dashboard["sync_status"] = "sync_pending"
    dashboard["updated_at"] = body["persisted_at"]
    write_json(DASHBOARD, dashboard)
    return body


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def task_store_path():
    return RUNTIME / "scheduler" / "tasks.json"


def load_task_store():
    return read_json(task_store_path(), {"runs": {}, "tasks": {}, "handoffs": {}, "attempts": {}, "events": [], "workers": {}, "scheduler_state": {}})


def save_task_store(store):
    write_json(task_store_path(), store)


def tail_text(path, limit=40000):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return ""
    return text[-limit:]


def load_sessions():
    sessions = []
    sessions_root = RUNTIME / "sessions"
    if sessions_root.exists():
        for path in sessions_root.glob("*/*.json"):
            item = read_json(path, {})
            if item:
                item["artifact_path"] = str(path.relative_to(ROOT)).replace("\\", "/")
                sessions.append(item)
    return sorted(sessions, key=lambda item: item.get("started_at") or item.get("created_at") or "", reverse=True)


def scheduler_view():
    store = load_task_store()
    workers = []
    for worker in store.get("workers", {}).values():
        worker_id = worker.get("worker_id", "")
        enriched = dict(worker)
        enriched["stdout_log"] = f"project/.agent-runtime/current/scheduler/logs/{worker_id}.stdout.log"
        enriched["stderr_log"] = f"project/.agent-runtime/current/scheduler/logs/{worker_id}.stderr.log"
        workers.append(enriched)
    return {
        "ok": True,
        "scheduler_state": store.get("scheduler_state", {}),
        "router_state": store.get("router_state", read_json(RUNTIME / "scheduler" / "router-state.json", {})),
        "runs": list(store.get("runs", {}).values()),
        "tasks": list(store.get("tasks", {}).values()),
        "handoffs": list(store.get("handoffs", {}).values()),
        "attempts": list(store.get("attempts", {}).values()),
        "workers": workers,
        "sessions": load_sessions(),
        "events": store.get("events", [])[-200:],
    }


def dashboard_html():
    return """<!doctype html>
<html lang=\"en\">
<head>
  <meta charset=\"utf-8\">
  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">
  <title>CodeFactory Sessions</title>
  <style>
    body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#0f172a;color:#e2e8f0} header{padding:16px 20px;background:#111827;border-bottom:1px solid #334155} main{display:grid;grid-template-columns:360px 1fr;gap:16px;padding:16px}.card{background:#111827;border:1px solid #334155;border-radius:10px;padding:12px}.row{padding:10px;border-bottom:1px solid #1f2937;cursor:pointer}.row:hover{background:#1e293b}.muted{color:#94a3b8;font-size:12px}.pill{display:inline-block;border-radius:999px;padding:2px 8px;background:#334155;font-size:12px}pre{white-space:pre-wrap;word-break:break-word;background:#020617;border-radius:8px;padding:12px;min-height:320px;max-height:70vh;overflow:auto}button{background:#2563eb;color:white;border:0;border-radius:6px;padding:7px 10px}select{background:#020617;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px}@media(max-width:900px){main{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <header><strong>CodeFactory Sessions</strong> <span id=\"status\" class=\"muted\"></span></header>
  <main>
    <section class=\"card\"><button onclick=\"load()\">Refresh</button><h3>Agents / Workers</h3><div id=\"workers\"></div><h3>Sessions</h3><div id=\"sessions\"></div></section>
    <section class=\"card\"><div><select id=\"stream\"><option value=\"stdout\">stdout</option><option value=\"stderr\">stderr</option></select> <span id=\"selected\" class=\"muted\">No worker selected</span></div><pre id=\"logs\"></pre></section>
  </main>
  <script>
    let selectedWorker = null;
    async function api(path){ const res = await fetch(path); return await res.json(); }
    function row(title, meta, onClick){ const el=document.createElement('div'); el.className='row'; el.innerHTML=`<div>${title}</div><div class=\"muted\">${meta}</div>`; el.onclick=onClick; return el; }
    async function showLogs(worker){ selectedWorker = worker; document.getElementById('selected').textContent = worker.worker_id; const stream=document.getElementById('stream').value; const data=await api(`/api/logs?worker_id=${encodeURIComponent(worker.worker_id)}&stream=${stream}`); document.getElementById('logs').textContent=data.log || '(no log captured yet)'; }
    document.getElementById('stream').onchange=()=>{ if(selectedWorker) showLogs(selectedWorker); };
    async function load(){ const data=await api('/api/scheduler'); const router=data.router_state||{}; document.getElementById('status').textContent=`${data.tasks.length} tasks, ${data.workers.length} workers, ${data.sessions.length} sessions, router ${router.status || 'unknown'}`; const workers=document.getElementById('workers'); workers.innerHTML=''; data.workers.forEach(w=>workers.appendChild(row(`${w.role} <span class=\"pill\">${w.status}</span>`, `${w.task_id} / ${w.worker_id}`, ()=>showLogs(w)))); const sessions=document.getElementById('sessions'); sessions.innerHTML=''; data.sessions.forEach(s=>sessions.appendChild(row(`${s.role || s.agent} <span class=\"pill\">${s.status}</span>`, `${s.task_id} / ${s.session_id || ''}`, ()=>{}))); }
    load(); setInterval(load, 5000);
  </script>
</body>
</html>"""


def append_task_event(store, task_id, event_type, payload):
    store.setdefault("events", []).append({"event_id": f"evt-{uuid.uuid4()}", "task_id": task_id, "event_type": event_type, "payload": payload, "created_at": now_iso()})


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
        "started_at": task.get("started_at"),
        "db_backed": True,
        "next_handoff": "record result, handoff, blocker, or failure through runtime APIs"
    })
    return str(path.relative_to(ROOT)).replace("\\", "/")


def enqueue_task(body):
    store = load_task_store()
    run_id = body.get("run_id") or "local-run"
    task_id = body["task_id"]
    now = now_iso()
    store.setdefault("runs", {}).setdefault(run_id, {"run_id": run_id, "selected_folder": body.get("selected_folder", "."), "status": "active", "created_at": now})
    task = {
        "task_id": task_id,
        "run_id": run_id,
        "parent_task_id": body.get("parent_task_id"),
        "role": body.get("role") or body.get("to_agent") or body.get("agent_role"),
        "selected_folder": body.get("selected_folder", "."),
        "status": "ready",
        "workflow_stage": body.get("workflow_stage"),
        "next_workflow_stage": body.get("next_workflow_stage"),
        "read_scope": body.get("read_scope", []),
        "edit_scope": body.get("edit_scope", []),
        "execute_scope": body.get("execute_scope", []),
        "required_action": body.get("required_action", ""),
        "acceptance_criteria": body.get("acceptance_criteria", []),
        "attempt": int(body.get("attempt", 0)),
        "max_retries": int(body.get("max_retries", 2)),
        "created_at": now,
        "updated_at": now,
        "metadata": body.get("metadata", {})
    }
    store.setdefault("tasks", {})[task_id] = task
    if body.get("from_agent") and body.get("to_agent"):
        handoff_id = body.get("handoff_id") or f"handoff-{uuid.uuid4()}"
        store.setdefault("handoffs", {})[handoff_id] = {"handoff_id": handoff_id, "run_id": run_id, "task_id": task_id, "from_agent": body["from_agent"], "to_agent": body["to_agent"], "lifecycle_status": "pending", "workflow_stage": body.get("workflow_stage"), "next_workflow_stage": body.get("next_workflow_stage"), "payload": body, "created_at": now}
    append_task_event(store, task_id, "task_enqueued", {"role": task["role"], "status": "ready"})
    save_task_store(store)
    return task


def claim_task(body):
    store = load_task_store()
    task = store.setdefault("tasks", {}).get(body["task_id"])
    if not task:
        return None, "task not found"
    if task.get("role") != body.get("agent_role"):
        return None, f"task role {task.get('role')} does not match claimant {body.get('agent_role')}"
    if task.get("status") not in CLAIMABLE_STATUSES:
        return None, f"task is not claimable from status {task.get('status')}"
    now = now_iso()
    attempt = int(task.get("attempt", 0)) + 1
    claim_id = body.get("claim_id") or f"claim-{uuid.uuid4()}"
    worker_id = body.get("worker_id") or f"worker-{uuid.uuid4()}"
    session_id = body.get("session_id") or f"{task['role']}-{int(time.time())}"
    task.update({"status": "running", "claim_id": claim_id, "worker_id": worker_id, "session_id": session_id, "attempt": attempt, "lease_expires_at": body.get("lease_expires_at"), "heartbeat_at": now, "started_at": now, "updated_at": now})
    attempt_id = f"{task['task_id']}-{attempt}"
    store.setdefault("attempts", {})[attempt_id] = {"attempt_id": attempt_id, "run_id": task["run_id"], "task_id": task["task_id"], "attempt": attempt, "claim_id": claim_id, "worker_id": worker_id, "session_id": session_id, "status": "running", "started_at": now, "heartbeat_at": now, "last_progress_at": now, "files_touched": [], "commands_run": [], "artifacts": []}
    session_path = write_session_artifact(task)
    append_task_event(store, task["task_id"], "task_claimed_started", {"claim_id": claim_id, "worker_id": worker_id, "session_id": session_id, "attempt": attempt, "session_artifact": session_path})
    save_task_store(store)
    return {"task": task, "attempt": store["attempts"][attempt_id], "session_artifact": session_path}, None


def heartbeat_task(body):
    store = load_task_store()
    task = store.setdefault("tasks", {}).get(body["task_id"])
    if not task or task.get("claim_id") != body.get("claim_id"):
        return None, "active claim not found"
    now = now_iso()
    task.update({"heartbeat_at": now, "lease_expires_at": body.get("lease_expires_at", task.get("lease_expires_at")), "updated_at": now})
    attempt_id = f"{task['task_id']}-{task.get('attempt', 0)}"
    attempt = store.setdefault("attempts", {}).get(attempt_id)
    if attempt:
        attempt.update({"heartbeat_at": now, "last_progress_at": now})
        attempt["files_touched"] = body.get("files_touched", attempt.get("files_touched", []))
        attempt["commands_run"] = body.get("commands_run", attempt.get("commands_run", []))
        attempt["bounded_logs"] = body.get("bounded_logs", attempt.get("bounded_logs", ""))
        attempt["artifacts"] = body.get("artifacts", attempt.get("artifacts", []))
    append_task_event(store, task["task_id"], "task_heartbeat", {"claim_id": task.get("claim_id")})
    save_task_store(store)
    return {"task": task, "attempt": attempt}, None


def complete_task(body):
    store = load_task_store()
    task = store.setdefault("tasks", {}).get(body["task_id"])
    if not task or task.get("claim_id") != body.get("claim_id"):
        return None, "active claim not found"
    status_map = {"completed": "done", "blocked": "blocked", "failed": "failed"}
    now = now_iso()
    task.update({"status": status_map.get(body.get("status"), "failed"), "updated_at": now})
    attempt_id = f"{task['task_id']}-{task.get('attempt', 0)}"
    attempt = store.setdefault("attempts", {}).get(attempt_id)
    if attempt:
        attempt.update({"status": task["status"], "finished_at": now, "files_touched": body.get("files_changed", attempt.get("files_touched", [])), "commands_run": body.get("commands_run", attempt.get("commands_run", [])), "artifacts": body.get("artifacts", attempt.get("artifacts", [])), "bounded_logs": body.get("bounded_logs", attempt.get("bounded_logs", ""))})
    append_task_event(store, task["task_id"], "task_terminal_result", {"status": task["status"], "summary": body.get("summary", "")})
    save_task_store(store)
    return {"task": task, "attempt": attempt}, None


def reap_stale(body):
    store = load_task_store()
    now = now_iso()
    requeued = []
    blocked = []
    for task in store.setdefault("tasks", {}).values():
        if task.get("status") not in {"claimed", "running"}:
            continue
        reason = body.get("reason") or "lease_expired_or_worker_stale"
        if body.get("task_id") and task.get("task_id") != body.get("task_id"):
            continue
        attempt = int(task.get("attempt", 0))
        failure = {"failure_id": f"failure-{uuid.uuid4()}", "run_id": task["run_id"], "task_id": task["task_id"], "attempt": attempt, "failure_class": body.get("failure_class", "stuck_subagent"), "summary": reason, "last_heartbeat_at": task.get("heartbeat_at"), "recommended_strategy": body.get("recommended_strategy", "restart with prior attempt context"), "created_at": now}
        store.setdefault("failures", {})[failure["failure_id"]] = failure
        if attempt < int(task.get("max_retries", 2)):
            task.update({"status": "ready", "claim_id": None, "worker_id": None, "session_id": None, "lease_expires_at": None, "updated_at": now, "metadata": {**task.get("metadata", {}), "retry_context": failure}})
            requeued.append(task["task_id"])
        else:
            task.update({"status": "blocked", "updated_at": now, "metadata": {**task.get("metadata", {}), "blocked_context": failure}})
            blocked.append(task["task_id"])
        append_task_event(store, task["task_id"], "task_stale_recovered", failure)
    save_task_store(store)
    return {"requeued": requeued, "blocked": blocked}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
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
        if not self._authorized():
            self._send(401, {"ok": False, "error": "unauthorized"})
            return

        parsed = urlparse(self.path)
        if parsed.path == "/runtime/state":
            self._send(200, {"ok": True, "dashboard": read_json(DASHBOARD, {}), "query": parse_qs(parsed.query)})
            return
        if parsed.path == "/tasks/ready":
            query = parse_qs(parsed.query)
            role = query.get("role", [None])[0]
            store = load_task_store()
            tasks = [task for task in store.get("tasks", {}).values() if task.get("status") in CLAIMABLE_STATUSES and (not role or task.get("role") == role)]
            self._send(200, {"ok": True, "tasks": tasks})
            return
        if parsed.path == "/scheduler/state":
            store = load_task_store()
            self._send(200, {"ok": True, "scheduler_state": store.get("scheduler_state", {}), "workers": store.get("workers", {})})
            return
        if parsed.path == "/api/scheduler":
            self._send(200, scheduler_view())
            return
        if parsed.path == "/api/sessions":
            self._send(200, {"ok": True, "sessions": load_sessions()})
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
        if parsed.path in {"/", "/sessions"}:
            html = dashboard_html().encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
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
            self._send(202, {"ok": True, "queued": append_outbox(body), "write_mode": "async"})
            return
        if parsed.path == "/tasks/claim":
            result, error = claim_task(body)
            if error:
                self._send(409, {"ok": False, "error": error})
                return
            self._send(200, {"ok": True, "claim": result})
            return
        if parsed.path == "/tasks/enqueue":
            event = {"event_type": "task_enqueue", "to_status": "ready", **body}
            status, validation = validate_orchestration(event)
            if status != 200:
                self._send(status, validation)
                return
            self._send(202, {"ok": True, "task": enqueue_task(body), "started": False})
            return
        if parsed.path == "/tasks/heartbeat":
            result, error = heartbeat_task(body)
            if error:
                self._send(409, {"ok": False, "error": error})
                return
            self._send(200, {"ok": True, "heartbeat": result})
            return
        if parsed.path == "/tasks/complete":
            result, error = complete_task(body)
            if error:
                self._send(409, {"ok": False, "error": error})
                return
            self._send(200, {"ok": True, "result": result})
            return
        if parsed.path == "/scheduler/reap-stale":
            self._send(200, {"ok": True, "recovery": reap_stale(body)})
            return
        self._send(404, {"ok": False, "error": "not found"})


def main():
    host = os.environ.get("CODEFACTORY_API_HOST", "127.0.0.1")
    port = int(os.environ.get("CODEFACTORY_API_PORT", "8711"))
    required_token()
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"CodeFactory backend listening on http://{host}:{port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
