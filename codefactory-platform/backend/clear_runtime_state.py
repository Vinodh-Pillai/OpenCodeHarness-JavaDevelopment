import argparse

import psycopg


URL = "postgresql://codefactory@192.168.4.102:30432/codefactory"

RUN_SCOPED_TABLES = [
    "task_locks",
    "parent_return_locks",
    "task_failures",
    "task_artifacts",
    "task_events",
    "task_attempts",
    "worker_processes",
    "handoffs",
    "tasks",
    "task_claims",
    "edit_locks",
    "evidence_receipts",
    "orchestration_events",
    "runtime_outbox_events",
    "runs",
]

ALL_TABLES = [*RUN_SCOPED_TABLES, "scheduler_state"]


def count(conn, tables):
    return {table: conn.execute(f"select count(*) from {table}").fetchone()[0] for table in tables}


def clear_run(conn, run_id):
    for table in RUN_SCOPED_TABLES:
        conn.execute(f"delete from {table} where run_id = %s", [run_id])


def clear_all(conn):
    conn.execute("truncate " + ", ".join(ALL_TABLES) + " restart identity cascade")


parser = argparse.ArgumentParser(description="Clear CodeFactory PostgreSQL runtime state.")
group = parser.add_mutually_exclusive_group(required=True)
group.add_argument("--run_id")
group.add_argument("--all", action="store_true")
args = parser.parse_args()

with psycopg.connect(URL) as conn:
    tables = ALL_TABLES if args.all else RUN_SCOPED_TABLES
    before = count(conn, tables)
    if args.all:
        clear_all(conn)
    else:
        clear_run(conn, args.run_id)
    after = count(conn, tables)

print({"mode": "all" if args.all else "run_id", "run_id": args.run_id, "before": before, "after": after})
