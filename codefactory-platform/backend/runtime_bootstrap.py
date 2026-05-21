import os
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCHEMA = ROOT / "codefactory-platform" / "backend" / "schema.sql"
EVIDENCE = ROOT / "project" / ".agent-runtime" / "current" / "scheduler" / "runtime-setup.json"


def run(argv):
    proc = subprocess.run(argv, cwd=ROOT, text=True, capture_output=True)
    return {"argv": argv, "code": proc.returncode, "stdout_tail": proc.stdout[-2000:], "stderr_tail": proc.stderr[-2000:]}


def main():
    evidence = {
        "db_url_configured": bool(os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL")),
        "docker_compose_file": os.environ.get("CODEFACTORY_POSTGRES_COMPOSE", ""),
        "schema_path": "codefactory-platform/backend/schema.sql",
        "actions": []
    }
    compose = os.environ.get("CODEFACTORY_POSTGRES_COMPOSE")
    if compose:
        evidence["actions"].append(run(["docker", "compose", "-f", compose, "up", "-d", "postgres"]))
    pg_url = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
    evidence["actions"].append(run(["psql", pg_url, "-v", "ON_ERROR_STOP=1", "-f", str(SCHEMA)]))
    evidence["scheduler_configured"] = bool(os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND"))
    EVIDENCE.parent.mkdir(parents=True, exist_ok=True)
    EVIDENCE.write_text(__import__("json").dumps(evidence, indent=2), encoding="utf-8")
    print(str(EVIDENCE.relative_to(ROOT)).replace("\\", "/"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
