# IPTV Bundle Engine — implementation boundary

This branch introduces a **DebridUI-native declarative bundle format** as a first step toward a Rokkr-like source manager. It is intentionally not advertised as WATCHED/Rokkr-compatible.

## Current contract

- A bundle is JSON metadata with a stable ID, display name, optional description, and 1–30 M3U source declarations.
- Each source has a stable ID, display name, an HTTPS playlist URL, and an optional HTTPS XMLTV URL.
- Unknown fields are rejected. No scripts, JavaScript, executable add-ons, or remote code are accepted.
- Source IDs must be unique within a bundle.
- URLs containing embedded credentials, local hostnames, and obvious private IPv4/IPv6 literals are rejected.
- The validator only parses metadata. It does **not** fetch playlists, resolve DNS, authorize streams, or bypass provider access controls.

## Required before enabling remote imports

A server-side importer must independently:
1. Resolve DNS and reject loopback, private, link-local, multicast, reserved, and IPv4-mapped IPv6 addresses.
2. Revalidate every redirect target (or disable redirects), pin the validated destination where possible, and defend against DNS rebinding.
3. Enforce HTTPS, response timeouts, content-type checks, and strict byte/channel limits.
4. Keep provider credentials out of URLs, logs, browser storage, and exported playlists.
5. Require users to confirm they are authorized to access and redistribute each source.
6. Treat EPG and stream URLs as untrusted data; never execute add-on code.

## WATCHED/Rokkr compatibility

The WATCHED ecosystem uses add-on contracts (including IPTV and worker-style add-ons), not just a JSON list of M3U URLs. A future compatibility adapter must be implemented against the official SDK types and tested with a permitted sample add-on. Until then this feature is a separate DebridUI bundle format, not a Rokkr bundle importer.

## Scope and deployment

This work is isolated to `test/rokkr-bundle-engine-20261212`. It does not change the existing IPTV page, VXParser/VAVOO code, production service, or Render deployment configuration.
