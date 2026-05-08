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
            dashboard = read_json(DASHBOARD, {"tasks": []})
            self._send(200, {"ok": True, "tasks": [task for task in dashboard.get("tasks", []) if task.get("status") == "ready"]})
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
            event = {"event_type": "task_claim", "to_status": "claimed", "from_status": "ready", **body}
            status, validation = validate_orchestration(event)
            if status != 200:
                self._send(status, validation)
                return
            self._send(200, {"ok": True, "claim": append_outbox(event)})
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
