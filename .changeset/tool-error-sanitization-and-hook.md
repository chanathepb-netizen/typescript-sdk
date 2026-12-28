---
'@modelcontextprotocol/server': minor
---

Add `ToolError`, opt-in `McpServerOptions.sanitizeToolErrors` (default `false`), and fail-closed `McpServerOptions.onToolError` with a `stage` discriminator (`'input_validation' | 'execution' | 'output_validation'`) for `tools/call` error handling.
