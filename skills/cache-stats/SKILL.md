---
name: cache-stats
description: >-
  Show cross-session and cross-project token analytics (today, yesterday, 7d,
  30d), cache savings, model breakdown, MCP/tool usage, and live model quotas.
  Use when the user asks for usage statistics, costs across projects, or runs
  /cache-stats.
---

# Cache Stats

Show the user cross-session and cross-project token analytics:

1. Call the `cache_stats` MCP tool from the `cache-meter` plugin (`args: {}`).
2. Summarize the top takeaways concisely (today/7d/30d input-equivalent spend, overall cache hit %, top project, and remaining model quotas) alongside the rendered interactive widget.
