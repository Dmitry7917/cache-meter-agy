---
name: cache-settings
description: >-
  View or update cache-meter settings (prompt cache TTL, yellow/orange/red
  context thresholds in thousands of tokens, warning thresholds, and inline
  turn summary hook toggle). Use when the user wants to configure cache-meter
  or runs /cache-settings.
---

# Cache Settings

Inspect or update `cache-meter` preferences:

1. Call `configure_cache_meter` from the `cache-meter` plugin.
2. With no arguments (`{}`), it returns the current settings. With explicit parameters (`ttlMinutes`, `yellowK`, `orangeK`, `redK`, `warnExpiredOverK`, `warnBigResultK`, `warnRepeatedRead`, `inlineSummaryHook`, `expiredPreHook`, `keepaliveEnabled`, `keepaliveMinutes`, `keepaliveMinContextK`), it updates and persists them to `PLUGIN_DATA/settings.json`.
3. Confirm the updated values clearly to the user.
