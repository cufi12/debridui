# DebridUI + VxParser 1.5.0 isolated integration-test image.
FROM oven/bun:1 AS base
WORKDIR /app

# Pin the published 1.5.0 source distribution by its PyPI SHA-256 digest.
# Fail closed if the downloaded artifact differs, then sanitize embedded
# upstream credentials before any VXParser module can initialize its database.
COPY scripts/vxparser_sanitize.py /tmp/vxparser_sanitize.py
COPY scripts/vxparser_patch.py /tmp/vxparser_patch.py

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -c 'import hashlib, urllib.request; url="https://files.pythonhosted.org/packages/source/v/vxparser/vxparser-1.5.0.tar.gz"; data=urllib.request.urlopen(url, timeout=30).read(); expected="9bc6cf79f93ae002f4daabb8a6a419023037fcfd5ccc19ab3d4c264915daf9ee"; actual=hashlib.sha256(data).hexdigest(); assert actual == expected, f"VXParser 1.5.0 source SHA-256 mismatch: {actual}"; open("/tmp/vxparser-1.5.0.tar.gz","wb").write(data)' \
    && python3 -m venv /opt/vxparser-venv \
    && /opt/vxparser-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/vxparser-venv/bin/pip install --no-cache-dir /tmp/vxparser-1.5.0.tar.gz \
    && /opt/vxparser-venv/bin/python -c 'from pathlib import Path; import importlib.util, sys, importlib.metadata as metadata; spec=importlib.util.find_spec("vxparser"); assert spec and spec.submodule_search_locations, "VXParser package could not be located"; root=Path(next(iter(spec.submodule_search_locations))).resolve(); sys.path.insert(0, "/tmp"); from vxparser_sanitize import sanitize_embedded_credentials; sanitize_embedded_credentials(root/"utils"/"common.py"); from vxparser_patch import patch_vavoo_resolver; patch_vavoo_resolver(root/"utils"/"vavoo.py"); api=(root/"api.py").read_text(encoding="utf-8"); services=(root/"services.py").read_text(encoding="utf-8"); assert metadata.version("vxparser") == "1.5.0", "Pinned VXParser source version is not 1.5.0"; assert "import utils.xstream as xstream" in api, "VXParser 1.5.0 API import-cycle patch point is missing"; assert all(key in services for key in ("db_start", "m3u8_start", "db_p", "m3u8_p")), "VXParser 1.5.0 refresh API is incompatible"; print("Pinned VXParser 1.5.0 artifact, credential sanitization, and API compatibility checks passed")' \
    && rm /tmp/vxparser_sanitize.py /tmp/vxparser_patch.py /tmp/vxparser-1.5.0.tar.gz \
    && chmod -R a+rwX /opt/vxparser-venv/lib/python3.*/site-packages/vxparser

FROM base AS deps
COPY package.json bun.lock* ./
RUN bun install --no-save

FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN python3 -m unittest discover -s scripts -p 'test_*.py'
ENV NEXT_PUBLIC_TRAKT_CLIENT_ID="__NEXT_PUBLIC_TRAKT_CLIENT_ID__"
ENV NEXT_PUBLIC_CORS_PROXY_URL="__NEXT_PUBLIC_CORS_PROXY_URL__"
ENV NEXT_PUBLIC_DISCORD_URL="__NEXT_PUBLIC_DISCORD_URL__"
ENV NEXT_PUBLIC_ANALYTICS_SCRIPT="__NEXT_PUBLIC_ANALYTICS_SCRIPT__"
ENV NEXT_PUBLIC_APP_URL="__NEXT_PUBLIC_APP_URL__"
ENV NEXT_PUBLIC_GOOGLE_CLIENT_ID="__NEXT_PUBLIC_GOOGLE_CLIENT_ID__"
ENV NEXT_PUBLIC_DISABLE_EMAIL_SIGNUP="__NEXT_PUBLIC_DISABLE_EMAIL_SIGNUP__"
RUN bun run build

FROM base AS runner
WORKDIR /app
LABEL org.opencontainers.image.title="DebridUI + VxParser 1.5.0 (isolated test)" \
      org.opencontainers.image.description="DebridUI with a locally pinned VxParser 1.5.0 FastAPI sidecar for integration testing." \
      org.opencontainers.image.source="https://github.com/cufi12/debridui"

ENV NODE_ENV=production PORT=3000 HOSTNAME="0.0.0.0" \
    VX_PARSER_ENABLED="true" VX_PARSER_PORT="8080"

RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --no-log-init -g nodejs nextjs
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/scripts ./scripts
COPY --chmod=755 .docker/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
USER nextjs
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["python3", "scripts/run-services.py"]
