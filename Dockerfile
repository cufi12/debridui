# DebridUI + VxParser isolated integration-test image.
FROM oven/bun:1 AS base
WORKDIR /app

# Pin the last upstream VXParser revision that uses the vto-iptv catalog endpoint.
# Version 1.4.9 reverted to the legacy endpoint and currently returns HTTP 500.
COPY scripts/vxparser_sanitize.py /tmp/vxparser_sanitize.py

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/vxparser-venv \
    && /opt/vxparser-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/vxparser-venv/bin/pip install --no-cache-dir https://github.com/Mastaaa1987/vxparser/archive/c70aadb8fd83d7d12c49f85c8b6605659d8fd9a4.zip \
    && /opt/vxparser-venv/bin/python -c 'from pathlib import Path; import importlib.util, sys; spec=importlib.util.find_spec("vxparser"); assert spec and spec.submodule_search_locations, "VXParser package could not be located"; root=Path(next(iter(spec.submodule_search_locations))).resolve(); sys.path.insert(0, "/tmp"); from vxparser_sanitize import sanitize_embedded_credentials; sanitize_embedded_credentials(root/"utils"/"common.py"); api=(root/"api.py").read_text(encoding="utf-8"); services=(root/"services.py").read_text(encoding="utf-8"); import importlib.metadata as metadata; assert metadata.version("vxparser") == "1.4.8.post1", "Pinned VXParser package version is not 1.4.8.post1"; vavoo=(root/"utils"/"vavoo.py").read_text(encoding="utf-8"); assert "vto-cluster/mediahubmx-catalog.json" in vavoo and (chr(34)+"catalogId"+chr(34)+":"+chr(34)+"vto-iptv"+chr(34)) in vavoo, "Expected VTO IPTV catalog endpoint is missing"; assert "import utils.xstream as xstream" in api, "Pinned VXParser API import-cycle patch point is missing"; assert all(key in services for key in ("db_start", "m3u8_start", "db_p", "m3u8_p")), "Pinned VXParser refresh API is incompatible"; print("Pinned VXParser 1.4.8-1 catalog endpoint, API compatibility and credential sanitization checks passed")' \
    && rm /tmp/vxparser_sanitize.py \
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
LABEL org.opencontainers.image.title="DebridUI + VxParser (test)" \
      org.opencontainers.image.description="DebridUI with a local VxParser FastAPI sidecar for integration testing." \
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
