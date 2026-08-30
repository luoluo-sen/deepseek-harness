# Agent Note: Antigravity contributes its Web dashboard entry to Settings

Status: implemented

English | [中文](2026-08-26-antigravity-settings-entry.zh.md)

## Problem

The Antigravity dashboard is a same-origin full page owned by the integration, while the Web application's discoverable administration navigation lives in the Settings panel. Requiring users to edit the browser URL hides an installed capability. Putting AGY knowledge in the Settings shell would instead leave a dead entry when the integration is absent and make core UI chrome own a feature-specific route.

## Decision

`@deepseek-ai/dsh-antigravity-orchestrator` ships a dynamic Web client bundle and contributes one `settings.section` entry named `agy`. Activating that section navigates the current page to the same-origin dashboard and uses `location.assign`, so browser Back returns to the Web GUI. The section stays mounted while navigation begins to avoid exposing the underlying page during the transition, and a native link remains as a fallback.

The Host normalizes the configured `routePrefix` and publishes it through `webserver/index-inject`. The browser resolves only that pathname against the current origin; it does not accept an external dashboard origin. Without a Host projection, the client falls back to `/agy`, which is the product default.

The contribution belongs to the integration fiber. Disabling or removing the integration removes the Settings entry, locale dictionary, dashboard route, and injected route value together. The Settings shell remains unaware of AGY and uses its normal fallback icon for the feature-owned section id.

## Alternatives considered

**Hard-code AGY in the Settings shell.** Rejected because the shell would advertise a route whose feature package might not be composed, and every external administration surface would require another core-shell condition.

**Embed the dashboard in an iframe.** Rejected because the dashboard owns full-page navigation, responsive layout, authentication prompts, and scroll behavior; embedding creates nested application chrome without reducing implementation or security complexity.

**Open a new browser tab.** Rejected because the same-origin dashboard is a direct continuation of the Settings action, and browser history already provides a predictable return path without multiplying tabs.

## Consequences

An installed 0.7 integration is discoverable from Settings and honors custom route prefixes. The dynamic client artifact becomes part of the package publication and build gates. A route that is unavailable still fails visibly in the current tab; the entry does not preflight the dashboard or conceal HTTP errors. Older integration packages without the client bundle do not gain the entry until upgraded.
