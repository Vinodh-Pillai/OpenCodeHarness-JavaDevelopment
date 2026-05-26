# Multi-LLM Support

## Purpose

Enable the harness to work with multiple LLM providers through endpoint abstraction.

## Core Principles

- **Provider Abstraction**: All LLM providers (Nous Portal, OpenRouter, NVIDIA NIM, etc.) use the same schema
- **Configurable Endpoint**: Each provider configured via endpoint URL and auth tokens
- **Runtime Switching**: No hard-coded model selection; choose via spec or runtime flag
- **Lazy Loading**: defer OpenAI SDK until needed (~240ms savings)
- **Intelligence Owner**: Default factory runs may use GPT-5.5 for requirement analysis, product decisions, planning, architecture, task slicing, risk review, and acceptance decisions. When a run or config explicitly sets all-local routing, those stages use `local-llm/Qwen/Qwen3.6-27B-FP8` and must record that policy in the startup receipt.
- **Implementation Delegation**: Implementation task packets are assigned to the local OpenAI-compatible model `local-implementation/Qwen/Qwen3.6-27B-FP8` at `http://192.168.4.103:8000/v1/`.
- **Verification Return**: Every local-model implementation must return artifacts, changed files, commands, and risks to GPT-5.5 for independent post-implementation verification before acceptance.

## Implementation Rules

1. **Endpoint Schema**: Define API endpoint, auth type, model name in config
2. **SDK Abstraction**: Wrap provider SDKs behind generic client interface
3. **Delegation Boundary**: Only concrete implementation work may use the local implementation model; planning, review, security decisions, and acceptance stay on GPT-5.5.
4. **Fallback Mechanism**: If the local implementation model is unavailable, record a blocker or ask GPT-5.5 to decide the retry path; do not silently move implementation to another model.
5. **Rate Limiting**: Track per-endpoint rate limits

## Active Routing

- `intelligence`: `local-llm/Qwen/Qwen3.6-27B-FP8`
- `implementation`: `local-implementation/Qwen/Qwen3.6-27B-FP8`
- `verification`: `local-llm/Qwen/Qwen3.6-27B-FP8`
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
  "model": "local-llm/Qwen/Qwen3.6-27B-FP8",
  "modelRouting": {
    "intelligence": "local-llm/Qwen/Qwen3.6-27B-FP8",
    "implementation": "local-implementation/Qwen/Qwen3.6-27B-FP8",
    "verification": "local-llm/Qwen/Qwen3.6-27B-FP8"
  }
}
```

## Skills to Update

- `developer`: multi-LLM API patterns
- `dag-planning`: LLM selection in task planning
- `runtime`: endpoint health checks and fallback
