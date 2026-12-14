# Changelog

## 0.4.6

- Read native DSH session statistics from `$DSH_HOME/sessions` for Token, cache hit rate and request-duration mean speed, without requiring requests to pass through Magpie.
- Show the DeepSeek Harness agent label and normalize DSH's `[provider, model]` model option for display and quota rules.

## 0.4.5

- Use SessionDetail as the plugin's display name.
- Edit the locally saved gateway address from the Magpie sidebar.
- Use gateway-provided quota names across all providers and remove CC Host branding.
- Resolve remote gateway quota sources to their unique namespaced provider before displaying or refreshing them.
- Read tab and session data from the host profile that installed the plugin, so Wailmer and Orca each follow their own sessions.

## 0.4.4

- Read native Antigravity statistics from both current CLI and legacy ACP account directories.
- Prefer the current CLI conversation file when present and retain exact native session identity checks.
- Log deduplicated native storage errors instead of silently treating unreadable statistics as an empty conversation. Preserve previous measurements on transient failures.

## 0.4.3

- Read focused Antigravity counters independently from pending gateway summaries, so switching sessions does not wait for unrelated requests.
- Keep complete status bar labels within Orca's 64-character limit, including source, Token and cache details. Shorten titles without splitting emoji.

## 0.4.2

- Skip account quota checks by configured model families or wildcard rules, independently of the gateway provider.
- Hide skipped quotas and their errors while preserving session TPS, Token and cache statistics.
- Cancel quota requests when switching to an ignored model; resume automatically for other models.

## 0.4.1

- Follow the focused conversation's actual provider in automatic quota mode.
- Display cchost Claude and Gemini quota separately even when both serve the same model.
- Show configured balance percentages and resets as quota windows when their labels identify what they measure.

## 0.4.0

- Remove the built-in quota-provider default and supplier-adapter packaging option.
- Discover quota sources from Magpie or compatible gateways; retain explicit source selection.
- Support HTTPS gateways, URL path prefixes and optional environment-based Bearer authentication.
- Refresh only the resolved quota source; preserve successful readings after refresh failures.
- Ship a universal macOS popup for Apple Silicon and Intel, with source and third-party notices.
- Publish gateway API, installation and local-storage compatibility documentation.

## 0.3.4

- Read native Antigravity request metadata when no matching gateway trace exists.
- Label native request speed separately from gateway decode speed.

## 0.3.3

- Prefer the Orca domain session database; use the journal database only when the domain file is absent.
- Preserve agent, model and effort metadata when speed statistics are unavailable.
