---
name: raa-remote
summary: Invoke licensed Rigare AI Agent remote capabilities via project MCP server only.
---
# Rigare AI Agent remote-only

Use MCP tools exposed by `raa`; the private engine never runs locally. Do not fabricate PASS or bypass the cloud authorization/validation. Ask before sending source code to the operator's server. When connectivity fails, report `UNKNOWN/UNAVAILABLE` rather than treating local fallbacks as verified Rigare AI Agent output.

## V6.0 verified response boundary

For source-grounded analysis, use the cloud `raa_agent_run` / `raa_truth_*`
verification route, or the project bridge `verify` command with the user's
explicit provider-transfer consent. Relay only `status=VERIFIED` and the
server-generated `safe_answer`. On `ABSTAIN` say **unverified**, never invent
facts or present raw model messages as verified. This skill is advisory for
native Claude/Codex chat and cannot intercept or block the host's own output.


## V7: deterministic, scoped source checks

The public `compare` command checks one JSON Pointer across 2–4 explicitly chosen
JSON snapshots. It requires `--consent-to-upload` and uploads them to the
Rigare AI Agent cloud (not to any external model). The result is only evidence consistency,
NOT factual truth. A mismatch returns ABSTAIN. Never describe ABSTAIN as success.
Use `raa_truth_consensus` through authenticated MCP when direct JSON comparison is
appropriate; do not invent a value when snapshots are contradictory.

## V10.1 PoC: exact target required
For raa_agent_run, the `task` string must be a JSON object: `{"symbol":"name","symbol_kind":"function"}` (or class), `{"pointer":"/x"}`, `{"quote":"exact text"}`, or `{}` for sha256. Supply one explicitly chosen source except json_consensus (2–4). Never silently guess a target from an ambiguous question; confirm the target before sending. Arbitrary natural-language questions and native host chat are outside this PoC.
