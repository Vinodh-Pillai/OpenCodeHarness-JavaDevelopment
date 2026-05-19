# Multi-LLM Support

## Purpose

Enable the harness to work with multiple LLM providers through endpoint abstraction.

## Core Principles

- **Provider Abstraction**: All LLM providers (Nous Portal, OpenRouter, NVIDIA NIM, etc.) use the same schema
- **Configurable Endpoint**: Each provider configured via endpoint URL and auth tokens
- **Runtime Switching**: No hard-coded model selection; choose via spec or runtime flag
- **Lazy Loading**: defer OpenAI SDK until needed (~240ms savings)
- **Intelligence Owner**: GPT-5.5 owns requirement analysis, product decisions, planning, architecture, task slicing, risk review, and acceptance decisions.
- **Implementation Delegation**: Implementation task packets are assigned to the local OpenAI-compatible model `local-implementation/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP` at `http://192.168.4.103:8000/v1/`.
- **Verification Return**: Every local-model implementation must return artifacts, changed files, commands, and risks to GPT-5.5 for independent post-implementation verification before acceptance.

## Implementation Rules

1. **Endpoint Schema**: Define API endpoint, auth type, model name in config
2. **SDK Abstraction**: Wrap provider SDKs behind generic client interface
3. **Delegation Boundary**: Only concrete implementation work may use the local implementation model; planning, review, security decisions, and acceptance stay on GPT-5.5.
4. **Fallback Mechanism**: If the local implementation model is unavailable, record a blocker or ask GPT-5.5 to decide the retry path; do not silently move implementation to another model.
5. **Rate Limiting**: Track per-endpoint rate limits

## Active Routing

- `intelligence`: `openai/gpt-5.5`
- `implementation`: `local-implementation/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP`
- `verification`: `openai/gpt-5.5`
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
        "sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP": {}
      }
    }
  },
  "model": "openai/gpt-5.5",
  // "modelRouting": {
  //   "intelligence": "openai/gpt-5.5",
  //   "implementation": "local-implementation/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP",
  //   "verification": "openai/gpt-5.5"
  // }
}
```

## Skills to Update

- `developer`: multi-LLM API patterns
- `dag-planning`: LLM selection in task planning
- `runtime`: endpoint health checks and fallback
