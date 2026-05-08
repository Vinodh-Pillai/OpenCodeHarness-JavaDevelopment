# CodeFactory OpenCode 100X Framework

This package upgrades CodeFactory from "agents + skills" into a governed agentic runtime:

- Skills define repeatable behavior, including what the agent can and cannot do.
- Tools define actual executable actions with input schemas.
- OpenCode permissions decide whether a tool is allowed, denied, or requires approval.
- PostgreSQL owns operational runtime state.
- File artifacts remain useful for local inspection, handoff, and audit evidence.
- OpenCode CLI/VS Code plugin sessions become replaceable task workers.

## Architecture

```text
Web Dashboard
  -> CodeFactory Backend API
    -> PostgreSQL Runtime Store
    -> OpenCode CLI / VS Code sessions
      -> Agents
        -> Skills
        -> Custom tools
        -> MCP tools
```

## Install

Windows PowerShell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-codefactory-opencode.ps1 -ProjectRoot "C:\path\to\repo"
```

Multiple projects:

```powershell
.\install-codefactory-opencode.ps1 `
  -ProjectRoot "C:\repo\main" `
  -AdditionalProjectRoots "C:\repo\backend","C:\repo\frontend"
```

Linux/macOS/WSL:

```bash
chmod +x ./install-codefactory-opencode.sh
./install-codefactory-opencode.sh /path/to/repo
```

## Start PostgreSQL + Backend

```bash
cd codefactory-platform
docker compose up -d postgres adminer
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
python backend/app.py
```

Backend defaults to:

```text
http://localhost:8711
```

Set for OpenCode tools:

```bash
export CODEFACTORY_API_URL=http://localhost:8711
export CODEFACTORY_API_TOKEN=dev-token
```

PowerShell:

```powershell
$env:CODEFACTORY_API_URL="http://localhost:8711"
$env:CODEFACTORY_API_TOKEN="dev-token"
```

## Core Rule

Agents do not own runtime truth.

When PostgreSQL/backend configuration is present, PostgreSQL is the system of record. When it is not configured, `.agent-runtime/current` is the file-backed runtime source and outbox events are preserved so they can be pushed later. OpenCode sessions are replaceable workers in both modes.

File-backed mode is intentional for local, offline, parallel IDE, and multi-system work. Runtime artifacts include project name and run id so concurrent runs can be distinguished before syncing.

## Autonomous Factory Harness

This package now includes a local sandbox factory profile for enhancing OpenCode skills, tools, agents, rules, and instructions without implementing application features by accident.

Use it when you want the harness to turn a requirement document into iterative functional slices:

```text
/cf-factory <path-to-requirements-or-request>
```

The factory loop is:

```text
Product Owner -> Planner -> Architect -> Worker -> Tester -> Reviewer -> Leader Decision
```

Each agent must receive a bounded task packet with canonical project-root-relative read, edit, and execute scope. Local sandbox work can read, write, and validate harness files, but secrets, destructive commands, external roots, and production/shared deployment mutation remain denied or approval-gated.

See `docs/AUTONOMOUS_FACTORY.md` for the full model.

## First command to use inside OpenCode

```text
Use the codefactory-runtime skill. Inspect current PIR state. Claim the next ready task that matches your agent role. Follow the tool permissions and stop if the task requires unauthorized action.
```
