import os
import re
import signal
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def runtime_home() -> Path:
    if os.environ.get("CODEFACTORY_RUNTIME_HOME"):
        return Path(os.environ["CODEFACTORY_RUNTIME_HOME"]).resolve()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "CodeFactory"
    return Path(os.environ.get("XDG_STATE_HOME") or (Path.home() / ".local" / "state")) / "codefactory"


def selected_folder(value=None) -> Path:
    return Path(value or os.environ.get("CODEFACTORY_SELECTED_FOLDER") or os.getcwd()).resolve()


def service_runtime_root() -> Path:
    return runtime_home() / "service"


def safe_name(value, fallback="unknown") -> str:
    text = re.sub(r"[^A-Za-z0-9_.-]", "-", str(value or fallback))
    text = text.strip(".-")
    return text or fallback


def run_runtime_root(run_id) -> Path:
    return runtime_home() / "runs" / safe_name(run_id)


def runtime_root(value=None) -> Path:
    if os.environ.get("CODEFACTORY_RUN_ID"):
        return run_runtime_root(os.environ["CODEFACTORY_RUN_ID"])
    return service_runtime_root()


def runtime_relative(file, run_id=None) -> str:
    base = run_runtime_root(run_id) if run_id else service_runtime_root()
    return Path(file).resolve().relative_to(base.resolve()).as_posix()


def ensure_runtime_dirs(root: Path) -> Path:
    for rel in ["scheduler/logs", "scheduler/prompts", "worker-outbox", "sessions", "handoffs", "handoffs/pending", "handoffs/processed", "handoffs/failed", "blockers"]:
        (root / rel).mkdir(parents=True, exist_ok=True)
    return root


def kill_process_tree(pid) -> bool:
    if not pid:
        return False
    try:
        pid = int(pid)
    except Exception:
        return False
    if os.name == "nt":
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            return True
        except Exception:
            return False
    try:
        os.kill(pid, signal.SIGTERM)
        return True
    except Exception:
        return False
