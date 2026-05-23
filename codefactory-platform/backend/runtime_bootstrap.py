import os
import sys
from pathlib import Path

import psycopg


ROOT = Path(__file__).resolve().parents[2]
SCHEMA = ROOT / "codefactory-platform" / "backend" / "schema.sql"
EVIDENCE = ROOT / "project" / ".agent-runtime" / "current" / "scheduler" / "runtime-setup.json"


def main():
    pg_url = os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") or "postgresql://codefactory@192.168.4.102:30432/codefactory"
    evidence = {
        "db_url_configured": bool(os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL")),
        "postgres_url_source": "environment" if os.environ.get("CODEFACTORY_PG_URL") or os.environ.get("DATABASE_URL") else "kubernetes_default",
        "schema_path": "codefactory-platform/backend/schema.sql",
        "actions": []
    }
    with psycopg.connect(pg_url) as conn:
        conn.execute(SCHEMA.read_text(encoding="utf-8"))
    evidence["actions"].append({"action": "apply_schema", "driver": "psycopg", "code": 0})
    evidence["scheduler_configured"] = bool(os.environ.get("CODEFACTORY_OPENCODE_WORKER_COMMAND"))
    EVIDENCE.parent.mkdir(parents=True, exist_ok=True)
    EVIDENCE.write_text(__import__("json").dumps(evidence, indent=2), encoding="utf-8")
    print(str(EVIDENCE.relative_to(ROOT)).replace("\\", "/"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
