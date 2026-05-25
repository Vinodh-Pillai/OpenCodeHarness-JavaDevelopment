After harness repair passes, restart mortgage work with this narrower prompt:
Start Visioner for selected_folder=C:\Users\vinog\Documents\Requirements\Mortgage Pricing.
Mission: implement mortgage-pricing requirements incrementally from PII-01 through PII-18.
First inspect existing plans and requirements. Preserve useful prior artifacts as evidence.
Use sub-agent for Run-Research-repair, if anything goes wrong then fix it - you keep monitoring what is happening, keep fixing and help the task move - course correct and when it stopped then revert the necessary changes and start the next loop. 
Ensure that this is implementation biased, If the planners are keep getting looped and find what is required to fix in the harness level and in the selected_folder to get it fixed. 
At max spawn max 4 parallel process, don't overwhelm
Delivery rules:
- Use delivery_mode=incremental_pii.
- max_active_piis=1 until PII-01 completes end-to-end.
- Create a dependency map for PII-01 through PII-18.
- Only activate PII-01 initially.
- Do not elaborate future PIIs beyond dependency summary until the active PII closes.
- For PII-01, define one walking-skeleton with observable behavior.
- Implement only dependency-safe parallel tasks.
- max_parallel_agents=2 initially.
- Every subagent must produce a terminal artifact: result, handoff, blocker, or failure receipt.
- If a branch fails, run research-repair-rerun with bounded retries max_retries=3.
- If the same role pair loops twice without producing new evidence, block and escalate instead of spawning more agents.
- Do not concatenate ancestry into task IDs; use stable short IDs and metadata lineage.
- Record timing, logs, changed files, validation, and risks for every task.
Stop condition:
- Stop after all the PII's are implemented through product-owner closure for each PII's, or if a hard-stop safety condition is hit.
- Do not start next PII's unless the PII's blocked and after PII completion check previous PII's block cleared , if cleared then implement that PII.
