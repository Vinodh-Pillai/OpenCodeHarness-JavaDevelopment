import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
POLICY_PATH = ROOT / "project" / ".opencode" / "config" / "chain-of-command.json"
CHAIN_POLICY = json.loads(POLICY_PATH.read_text(encoding="utf-8"))

ALLOWED_HANDOFFS = CHAIN_POLICY["allowed_handoffs"]
STATE_TRANSITIONS = CHAIN_POLICY["state_transitions"]
STAGE_TRANSITIONS = CHAIN_POLICY["stage_transitions"]
WORKFLOW_STAGES = CHAIN_POLICY["workflow_stages"]
NEXT_ROLE_BY_ROLE = {role: ", ".join(targets) for role, targets in ALLOWED_HANDOFFS.items()}
UNAMBIGUOUS_NEXT_ROLE_BY_ROLE_STAGE = {
    (contract["from_role"], contract["from_workflow_stage"]): contract["to_role"]
    for contract in CHAIN_POLICY.get("route_contracts", [])
}
