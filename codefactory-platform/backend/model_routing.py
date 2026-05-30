import json
from pathlib import Path


ROUTING_PATH = Path(__file__).with_name("model_routing.json")


def load_model_routing():
    with ROUTING_PATH.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def model_alias(alias):
    routing = load_model_routing()
    return routing.get("aliases", {}).get(alias)


def model_for_role(role):
    routing = load_model_routing()
    alias = routing.get("role_aliases", {}).get(role)
    if not alias:
        return None
    return routing.get("aliases", {}).get(alias)
