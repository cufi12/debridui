# VXParser integration audit

## Scope and safety

This branch is based on `main`. It is an isolated review branch only.
Do not merge it into `main` or deploy it to the production Render service until
all checks below pass.

## Current repository state

- `main` already contains a Dockerfile and a VXParser sidecar integration.
- The Dockerfile on `main` pins VXParser source commit
  `b4c63e3a07c6fe7b0b3cb29bfca4a0e6d584bf5c` and asserts package version
  `1.4.9`.
- The `main` image sanitizes embedded upstream credentials before importing
  VXParser, applies the import-cycle compatibility patch, and runs the Python
  unit tests during the builder stage.
- The separate integration branch `test/vxparser-mainline-20261129` uses
  VXParser `1.5.0`, but its Dockerfile installs the package by version rather
  than pinning a source commit. Its startup path does not include the same
  credential-sanitization and test steps.
- The test branch also contains materially different Vavoo catalog fallback
  logic and stream proxy behavior. Those changes must be reviewed individually;
  do not copy the entire branch or merge its commit history.

## Integration policy

1. Keep `main` as the production baseline.
2. Keep VXParser disabled or isolated from production until a Docker deployment
   has been independently verified.
3. Pin any candidate VXParser release to an immutable upstream commit and
   verify the package version and expected API shape at image build time.
4. Preserve credential sanitization before any upstream module can initialize
   its settings database.
5. Preserve the authenticated stream proxy restrictions. Only explicitly
   supported stream routes should be reachable; management/configuration
   endpoints must never be exposed through the public proxy.
6. Port only individually reviewed fixes from the integration test branch.
   Do not import unrelated commits.
7. Never place provider credentials, tokens, signed URLs, or secret values in
   source files, logs, this document, or build arguments.

## Required validation before any production change

- Python unit tests pass in the Docker builder stage.
- The Next.js production build succeeds.
- Container starts with the intended non-root runtime user.
- VXParser health/readiness and playlist generation succeed after a cold start.
- Live HLS playback works, including redirect and segment URL handling.
- Invalid/missing stream tokens are rejected.
- Public stream proxy rejects management/configuration paths and private-host
  redirect targets.
- Vavoo catalog transient errors are handled without corrupting the channel DB.
- EPG refresh completes with bounded network timeouts.
- Filmpalast and Serienstream regression checks pass.
- Render test service deploy and runtime logs are checked before any production
  deployment is considered.

## Current decision

No VXParser 1.5.0 code has been promoted from the integration branch yet.
The current pinned 1.4.9 implementation on `main` remains the safer baseline
until the 1.5.0 source is pinned, sanitized, and passes the validation above.
