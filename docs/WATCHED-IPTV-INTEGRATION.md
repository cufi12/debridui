# WATCHED IPTV integration — implementation plan

## Goal
Replace the custom M3U-only bundle workflow with a DebridUI-native consumer for the public WATCHED addon protocol. This is an integration with addon metadata and IPTV addon actions, not a claim that WATCHED itself supplies a universal free channel catalogue.

## Protocol facts verified against the upstream `lamjar/watched-js` SDK (v0.32.0)
- Addon metadata is requested with HTTP POST to `<addon-url>/addon.watched`, with JSON request context (language/region).
- The SDK defines addon types `repository`, `worker`, `iptv`, and `bundle`.
- Repository addons return addon metadata and can reference other addon URLs.
- IPTV addons are valid when they expose an `iptv` action handler or a `playlistUrl`.
- Bundle addons describe requirements; they are not equivalent to a list of M3U URLs.
- The SDK engine validates action inputs/outputs and signatures. A DebridUI client must implement the consumer side; embedding the SDK's server engine would be the wrong direction.

Upstream reference: https://github.com/lamjar/watched-js

## Planned DebridUI architecture
1. Add a server-side WATCHED protocol client with strict HTTPS URL validation, redirect/DNS/IP SSRF protection, response size/time limits, and schema validation.
2. Accept a WATCHED repository/addon URL (not a hand-authored JSON manifest).
3. Discover addon metadata through `addon.watched`, recursively resolve repository entries with depth/count limits, and expose bundle requirements clearly.
4. For IPTV addons, consume the documented `iptv` action or `playlistUrl` only where supported by the public schema. Never execute third-party JavaScript in DebridUI.
5. Normalize channel records into DebridUI's existing IPTV model, preserving title, category, logo, EPG identifiers and stream URL when the addon supplies them.
6. Integrate normalized channels into the existing IPTV page/player and EPG parser, with caching and explicit refresh.
7. Keep the current M3U importer as an optional fallback, not as the primary WATCHED integration.

## Safety and product boundaries
- Do not scrape or hard-code private provider feeds.
- Do not bypass addon signatures, subscriptions, geoblocks, DRM, or provider authentication.
- An addon repository is a catalogue of integrations, not proof that every addon is safe or that every channel is licensed.
- No default repository or channel catalogue is configured until its official public URL and terms are verified.
- The initial implementation must use test fixtures and protocol tests before any live repository is enabled.

## Acceptance criteria
- Import by WATCHED repository/addon URL.
- Discover and display repository/addon metadata and bundle requirements.
- Load IPTV data through documented IPTV addon contracts.
- Merge/deduplicate channels and map EPG metadata where provided.
- Show useful errors for unsupported addon actions instead of silently treating every bundle as M3U.
- Typecheck, unit tests, build, then deploy only to the isolated Render test service.
