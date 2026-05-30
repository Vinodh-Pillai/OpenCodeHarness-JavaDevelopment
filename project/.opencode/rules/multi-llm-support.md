# Multi-LLM Support

## Purpose

Enable the harness to work with multiple LLM providers through endpoint abstraction.

## Core Principles

- **Provider Abstraction**: All LLM providers (Nous Portal, OpenRouter, NVIDIA NIM, etc.) use the same schema
- **Configurable Endpoint**: Each provider configured via endpoint URL and auth tokens
- **Runtime Switching**: Model routing is explicit through canonical aliases in `codefactory-platform/backend/model_routing.json`: planner, retry, final verification, and interactive work use GPT-5.5; implementation uses the local implementation model; review/test/release/runtime evidence roles use the local role model.
- **Lazy Loading**: defer OpenAI SDK until needed (~240ms savings)
- **Intelligence Owner**: Default interactive/native OpenCode Pilot sessions, planner roles, retries, final acceptance, and post-implementation verification use `openai/gpt-5.5`. Developer implementation uses `local-implementation/Qwen/Qwen3.6-27B-FP8`. Review/test/release/runtime evidence roles use `local-llm/Qwen/Qwen3.6-27B-FP8`.
- **Implementation Delegation**: Implementation task packets are assigned to the local OpenAI-compatible model `local-implementation/Qwen/Qwen3.6-27B-FP8` at `http://192.168.4.103:8000/v1/`.
- **Verification Return**: Every local-model implementation must return artifacts, changed files, commands, and risks to GPT-5.5 for independent post-implementation verification before acceptance.

## Implementation Rules

1. **Endpoint Schema**: Define API endpoint, auth type, model name in config
2. **SDK Abstraction**: Wrap provider SDKs behind generic client interface
3. **Delegation Boundary**: Native/non-role planning, CodeFactory planner roles, retries, final acceptance, and post-implementation verification stay on `openai/gpt-5.5`. First-attempt review/test/security/database/integration/release/runtime evidence roles use `local-llm/Qwen/Qwen3.6-27B-FP8`; developer implementation uses `local-implementation/Qwen/Qwen3.6-27B-FP8`.
4. **Retry Routing**: First attempts do not silently move CodeFactory role work to another model. A classified retry must set `retry_model_override: openai/gpt-5.5`; the override is attempt-scoped and must preserve the original CodeFactory role, task scope, route, artifacts, and acceptance criteria.
5. **Rate Limiting**: Track per-endpoint rate limits

## Active Routing

- `planner`: `openai/gpt-5.5`
- `implementation`: `local-implementation/Qwen/Qwen3.6-27B-FP8`
- `review`: `local-llm/Qwen/Qwen3.6-27B-FP8`
- `retry`: `openai/gpt-5.5`
- `final_verification`: `openai/gpt-5.5`
- `interactive`: `openai/gpt-5.5`
- `implementation_endpoint`: `http://192.168.4.103:8000/v1/`

Task packets that delegate implementation must include `implementation_model`, `verification_model`, expected artifacts, and an explicit handoff back to GPT-5.5 verification.

## Patterns

- `NVIDIA NIM Endpoint`: `https://integrate.api.nvidia.com/v1`
- `OpenRouter Endpoint`: `https://openrouter.ai/api/v1`
- `Nous Portal Endpoint`: `https://api.nousresearch.com/v1`

## Configuration

```json
{
  "provider": {
    "local-implementation": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://192.168.4.103:8000/v1/"
      },
      "models": {
        "Qwen/Qwen3.6-27B-FP8": {}
      }
    }
  },
  "model": "openai/gpt-5.5",
  "modelRouting": {
    "canonical_config": "codefactory-platform/backend/model_routing.json",
    "aliases": {
      "planner": "openai/gpt-5.5",
      "implementation": "local-implementation/Qwen/Qwen3.6-27B-FP8",
      "review": "local-llm/Qwen/Qwen3.6-27B-FP8",
      "retry": "openai/gpt-5.5",
      "final_verification": "openai/gpt-5.5",
      "interactive": "openai/gpt-5.5"
    }
  }
}
```

## Skills to Update

- `developer`: multi-LLM API patterns
- `dag-planning`: LLM selection in task planning
- `runtime`: endpoint health checks and fallback
