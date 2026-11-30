---
name: cache-meter
description: >-
  Show live token usage, context fill against quality thresholds, prompt cache
  TTL countdown, hit rate, subagent tokens, and Antigravity model quotas for
  the current conversation. Use when the user asks about token consumption,
  context fill, prompt cache TTL, or runs /cache-meter.
---

# Cache Meter

Show the user the interactive Cache Meter panel for the current conversation:

1. Call the `cache_meter` MCP tool from the `cache-meter` plugin (`args: {}` — or pass the current conversation ID if known).
2. The MCP App renders an interactive live meter card (context fill bar, prompt cache countdown, hit rate, turn history, tool token breakdown, and model quotas).
3. Keep your accompanying reply brief (1–2 sentences summarizing the key numbers returned by the tool, or pointing out the interactive card if rendered).
4. If the `cache-meter/cache-meter` sidecar is enabled and running, you may also include a single `[Cache Meter](sidecar://cache-meter/cache-meter/)` pill so the user can toggle the persistent Aux Pane view.
