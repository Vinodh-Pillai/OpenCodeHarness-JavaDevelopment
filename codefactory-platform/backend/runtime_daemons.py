#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import time
import csv
import io
from pathlib import Path
from urllib.request import urlopen

from runtime_paths import ROOT, selected_folder, service_runtime_root, kill_process_tree


SELECTED_FOLDER = selected_folder()
RUNTIME_DIR = service_runtime_root() / "scheduler"
LOG_DIR = RUNTIME_DIR / "logs"
PID_FILE = RUNTIME_DIR / "daemons.json"
RESTART_REQUEST = RUNTIME_DIR / "restart-request.json"
RESTART_OPS = RUNTIME_DIR / "restart-ops"
BACKEND_SCRIPT = ROOT / "codefactory-platform" / "backend" / "app.py"
SCHEDULER_SCRIPT = ROOT / "codefactory-platform" / "backend" / "scheduler_python.py"
WATCHDOG_SCRIPT = ROOT / "codefactory-platform" / "backend" / "runtime_watchdog_python.py"
WORKER_SUPERVISOR_SCRIPT = ROOT / "codefactory-platform" / "backend" / "worker_supervisor_python.py"
BACKEND_URL = os.environ.get("CODEFACTORY_BACKEND_URL") or os.environ.get("CODEFACTORY_API_URL") or "http://127.0.0.1:8711"
READINESS_TIMEOUT_SECONDS = int(os.environ.get("CODEFACTORY_DAEMON_READINESS_TIMEOUT_SECONDS") or "30")


def ensure_dirs():
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    RESTART_OPS.mkdir(parents=True, exist_ok=True)


def read_json(path: Path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return fallback


def write_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")


def is_alive(pid):
    if not pid:
        return False
    if os.name == "nt":
        result = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, check=False, creationflags=creationflags(), startupinfo=startupinfo())
        output = result.stdout.strip()
        if not output or output.startswith("INFO:"):
            return False
        try:
            rows = list(csv.reader(io.StringIO(output)))
            return any(len(row) > 1 and row[1] == str(pid) for row in rows)
        except Exception:
            return False
    try:
        os.kill(int(pid), 0)
        return True
    except Exception:
        return False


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


def python_executable():
    return sys.executable or ("py" if os.name == "nt" else "python3")


def spawn_daemon(script: Path, name: str, env):
    ensure_dirs()
    stdout = open(LOG_DIR / f"{name}.stdout.log", "a", encoding="utf-8")
    stderr = open(LOG_DIR / f"{name}.stderr.log", "a", encoding="utf-8")
    proc = subprocess.Popen([python_executable(), "-u", str(script)], cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, env=env, creationflags=creationflags(), startupinfo=startupinfo(), close_fds=False if os.name == "nt" else True)
    stdout.close()
    stderr.close()
    return proc


def pid_file_daemons():
    pids = read_json(PID_FILE, {})
    rows = [
        {"pid": pids.get("backend_pid"), "command": str(BACKEND_SCRIPT), "name": "backend"},
        {"pid": pids.get("agent_orchestrator_pid"), "command": str(SCHEDULER_SCRIPT), "name": "agent-orchestrator"},
        {"pid": pids.get("runtime_watchdog_pid"), "command": str(WATCHDOG_SCRIPT), "name": "runtime-watchdog"},
    ]
    return [row for row in rows if row.get("pid") and is_alive(row["pid"])]


def stale_pid_entries():
    pids = read_json(PID_FILE, {})
    rows = [
        {"pid": pids.get("backend_pid"), "command": str(BACKEND_SCRIPT), "name": "backend"},
        {"pid": pids.get("agent_orchestrator_pid"), "command": str(SCHEDULER_SCRIPT), "name": "agent-orchestrator"},
        {"pid": pids.get("runtime_watchdog_pid"), "command": str(WATCHDOG_SCRIPT), "name": "runtime-watchdog"},
    ]
    return [row for row in rows if row.get("pid") and not is_alive(row["pid"])]


def start_direct():
    ensure_dirs()
    env = {**os.environ, "CODEFACTORY_SELECTED_FOLDER": str(SELECTED_FOLDER)}
    env["CODEFACTORY_WORKER_SUPERVISOR"] = str(WORKER_SUPERVISOR_SCRIPT)
    if env.get("CODEFACTORY_ALLOW_EXTERNAL_SCHEDULER_CONCURRENCY") != "1":
        env["CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY"] = "100"
        env["CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL"] = "100"
        env["CODEFACTORY_SCHEDULER_ROLE_CONCURRENCY"] = json.dumps({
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
        })
    else:
        env.setdefault("CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY", "100")
        env.setdefault("CODEFACTORY_SCHEDULER_MAX_SPAWN_PER_POLL", env["CODEFACTORY_SCHEDULER_GLOBAL_CONCURRENCY"])
    existing = read_json(PID_FILE, {})
    active = {
        "backend_pid": existing.get("backend_pid") if is_alive(existing.get("backend_pid")) else None,
        "agent_orchestrator_pid": existing.get("agent_orchestrator_pid") if is_alive(existing.get("agent_orchestrator_pid")) else None,
        "runtime_watchdog_pid": existing.get("runtime_watchdog_pid") if is_alive(existing.get("runtime_watchdog_pid")) else None,
    }
    if not active["backend_pid"]:
        active["backend_pid"] = spawn_daemon(BACKEND_SCRIPT, "backend", env).pid
    if not active["agent_orchestrator_pid"]:
        active["agent_orchestrator_pid"] = spawn_daemon(SCHEDULER_SCRIPT, "agent-orchestrator", env).pid
    if not active["runtime_watchdog_pid"]:
        active["runtime_watchdog_pid"] = spawn_daemon(WATCHDOG_SCRIPT, "runtime-watchdog", env).pid
    write_json(PID_FILE, {**active, "selected_folder": str(SELECTED_FOLDER), "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S")})
    return {"ok": True, "action": "start", **active}


def stop():
    ensure_dirs()
    killed = []
    for proc in pid_file_daemons():
        if kill_process_tree(proc["pid"]):
            killed.append(proc)
    write_json(PID_FILE, {"backend_pid": None, "agent_orchestrator_pid": None, "runtime_watchdog_pid": None, "stopped_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "killed": killed})
    return {"ok": True, "action": "stop", "killed": killed}


def status():
    ensure_dirs()
    return {"ok": True, "pid_file": read_json(PID_FILE, {}), "matching_processes": pid_file_daemons(), "stale_pid_entries": stale_pid_entries(), "selected_folder": str(SELECTED_FOLDER), "daemon_entrypoint": "python", "scheduler_script": str(SCHEDULER_SCRIPT), "watchdog_script": str(WATCHDOG_SCRIPT), "worker_supervisor_script": str(WORKER_SUPERVISOR_SCRIPT)}


def request_backend_health():
    try:
        with urlopen(f"{BACKEND_URL}/api/scheduler", timeout=3) as response:
            return response.status < 500
    except Exception:
        return False


def wait_for_readiness():
    deadline = time.time() + READINESS_TIMEOUT_SECONDS
    while time.time() < deadline:
        if request_backend_health():
            return {"ok": True, "url": f"{BACKEND_URL}/api/scheduler"}
        time.sleep(0.5)
    return {"ok": False, "url": f"{BACKEND_URL}/api/scheduler", "timeout_seconds": READINESS_TIMEOUT_SECONDS}


def bootstrap():
    if request_backend_health():
        return {"ok": True, "action": "bootstrap", "already_running": True, "readiness": {"ok": True, "url": f"{BACKEND_URL}/api/scheduler"}}
    result = start_direct()
    result["readiness"] = wait_for_readiness()
    return result


def restart():
    stopped = stop()
    started = start_direct()
    started["stopped"] = stopped
    started["readiness"] = wait_for_readiness()
    return started


def restart_async():
    ensure_dirs()
    op_id = f"restart-{int(time.time() * 1000)}"
    op_file = RESTART_OPS / f"{op_id}.json"
    write_json(op_file, {"op_id": op_id, "status": "started", "requested_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "launcher": "python"})
    flags = creationflags()
    proc = subprocess.Popen([python_executable(), str(Path(__file__).resolve()), "restart-child", str(op_file)], cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={**os.environ, "CODEFACTORY_SELECTED_FOLDER": str(SELECTED_FOLDER)}, creationflags=flags, startupinfo=startupinfo(), close_fds=False if os.name == "nt" else True)
    write_json(op_file, {"op_id": op_id, "status": "spawned", "helper_pid": proc.pid, "requested_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "launcher": "python"})
    return {"ok": True, "action": "restart-async", "launcher": "python", "op_id": op_id, "helper_pid": proc.pid, "op_file": str(op_file.relative_to(ROOT)).replace("\\", "/")}


def restart_child(op_file):
    path = Path(op_file)
    write_json(path, {**read_json(path, {}), "status": "stopping", "child_pid": os.getpid()})
    stop()
    write_json(path, {**read_json(path, {}), "status": "starting"})
    result = start_direct()
    write_json(path, {**read_json(path, {}), "status": "waiting_for_readiness", "pid_file": read_json(PID_FILE, {})})
    readiness = wait_for_readiness()
    write_json(path, {**read_json(path, {}), "status": "completed" if readiness.get("ok") else "started_unready", "readiness": readiness, "result": result, "completed_at": time.strftime("%Y-%m-%dT%H:%M:%S")})


def request_restart():
    ensure_dirs()
    write_json(RESTART_REQUEST, {"requested_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "reason": " ".join(sys.argv[2:]) or "manual non-blocking restart request"})
    return {"ok": True, "action": "request-restart", "path": str(RESTART_REQUEST.relative_to(ROOT)).replace("\\", "/")}


def deprecated_service(action):
    return {"ok": False, "action": action, "deprecated": True, "error": "Windows Task Scheduler integration is disabled. Use the PowerShell runtime_daemons.ps1 wrapper for start/restart; the backend scheduler owns polling and recovery."}


def require_windows_wrapper(action):
    if os.name == "nt" and action in {"start", "restart"} and os.environ.get("CODEFACTORY_DAEMON_POWERSHELL_CHILD") != "1":
        command = (
            'Start-Process -FilePath "conhost.exe" -ArgumentList @("--headless", "powershell.exe", "-WindowStyle", "Hidden", "-NoProfile", "-ExecutionPolicy", "Bypass", '
            f'"-File", "codefactory-platform/backend/runtime_daemons.ps1", "-Action", "{action}") '
            '-WorkingDirectory "<repo-root>" -WindowStyle Hidden'
        )
        return {"ok": False, "action": action, "error": f"Windows runtime daemon {action} must use the PowerShell wrapper background launch: {command}"}
    return None


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else "status"
    wrapper_error = require_windows_wrapper(action)
    if wrapper_error:
        print(json.dumps(wrapper_error, indent=2, default=str))
        sys.exit(2)
    if action == "start":
        result = start_direct()
    elif action == "bootstrap":
        result = bootstrap()
    elif action == "stop":
        result = stop()
    elif action == "restart":
        result = restart()
    elif action == "restart-async":
        result = restart_async()
    elif action == "restart-child":
        restart_child(sys.argv[2])
        return
    elif action == "status":
        result = status()
    elif action == "request-restart":
        result = request_restart()
    elif action in {"service-install", "service-uninstall", "service-status", "service-start"}:
        result = deprecated_service(action)
        print(json.dumps(result, indent=2, default=str))
        sys.exit(2 if action != "service-status" else 0)
    else:
        print("usage: python codefactory-platform/backend/runtime_daemons.py <start|bootstrap|stop|restart|restart-async|status|request-restart>", file=sys.stderr)
        sys.exit(2)
    print(json.dumps(result, indent=2, default=str))


if __name__ == "__main__":
    main()
