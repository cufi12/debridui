import { NextRequest, NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isPrivateHost(hostname: string) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0") {
        return true;
    }
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
        return false;
    }
    const [a, b] = parts;
    return (
        a === 10 ||
        a === 127 ||
        a === 0 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
    );
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
    const { path } = await context.params;
    const [token, ...upstreamPath] = path;
    if (!token || !verifyVxParserToken(token) || !upstreamPath.length) {
        return NextResponse.json({ error: "Ungültiger oder fehlender Playlist-Zugriff." }, { status: 401 });
    }
    // This public capability is intentionally restricted to IPTV live TV only.
    // Never expose VOD, film, series, or bridge management endpoints here.
    if (
        upstreamPath[0] !== "live" ||
        upstreamPath.length !== 4 ||
        upstreamPath[1] !== "debridui" ||
        upstreamPath[2] !== "pass" ||
        !/^[A-Za-z0-9_-]+\.m3u8$/i.test(upstreamPath[3])
    ) {
        return NextResponse.json({ error: "Nicht unterstützter Live-TV-Stream-Pfad." }, { status: 404 });
    }

    const safePath = upstreamPath.map((part) => encodeURIComponent(part)).join("/");
    const streamId = upstreamPath[upstreamPath.length - 1] || "unknown";
    console.info("[vxparser] Live-TV stream proxy request", { streamId });
    try {
        // Keep VXParser's redirect intact. HLS playlists commonly contain relative
        // segment URLs; following the redirect here would serve the remote playlist
        // under our proxy URL and make those relative segments point back to VXParser.
        const upstream = await fetch("http://127.0.0.1:8080/" + safePath, {
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(60000),
        });

        let currentUpstream = upstream;
        for (let attempt = 0; attempt < 5; attempt++) {
            if (currentUpstream.status < 300 || currentUpstream.status >= 400) break;
            const location = currentUpstream.headers.get("location");
            if (!location) {
                return NextResponse.json(
                    { error: "VXParser hat eine unvollständige Stream-Weiterleitung geliefert." },
                    { status: 502 }
                );
            }
            const target = new URL(location, "http://127.0.0.1:8080");
            if (!["http:", "https:"].includes(target.protocol) || isPrivateHost(target.hostname)) {
                return NextResponse.json(
                    { error: "VXParser hat ein ungültiges Stream-Ziel geliefert." },
                    { status: 502 }
                );
            }
            console.info("[vxparser] Live-TV stream proxy redirect", {
                streamId,
                attempt: attempt + 1,
                status: currentUpstream.status,
                targetHost: target.hostname,
                via: "debridui-hls-proxy",
            });

            const providerHeaders = {
                "User-Agent": "okhttp/4.11.0",
                Referer: "https://vavoo.to/",
            };
            const appPort = process.env.PORT || "3000";
            const proxyUrl = new URL("/api/iptv/stream", `http://127.0.0.1:${appPort}`);
            proxyUrl.searchParams.set("url", target.toString());
            proxyUrl.searchParams.set("headers", JSON.stringify(providerHeaders));
            const proxied = await fetch(proxyUrl, {
                cache: "no-store",
                redirect: "manual",
                signal: AbortSignal.timeout(60000),
            });
            console.info("[vxparser] Live-TV HLS proxy result", {
                streamId,
                attempt: attempt + 1,
                status: proxied.status,
                contentType: proxied.headers.get("content-type") || "unknown",
            });

            const retryableStatus = [403, 429, 500, 502, 503, 504].includes(proxied.status);
            if (retryableStatus && attempt < 4) {
                console.warn("[vxparser] Live-TV source failed; resolving a fresh source URL", {
                    streamId,
                    status: proxied.status,
                    nextAttempt: attempt + 2,
                    maxAttempts: 5,
                });
                await proxied.body?.cancel().catch(() => undefined);
                await new Promise((resolve) => setTimeout(resolve, [500, 1000, 1500, 2000][attempt]));
                // Ask VXParser for a fresh signed URL instead of repeatedly hitting
                // a possibly expired or temporarily unhealthy CDN address.
                currentUpstream = await fetch("http://127.0.0.1:8080/" + safePath, {
                    cache: "no-store",
                    redirect: "manual",
                    signal: AbortSignal.timeout(60000),
                });
                continue;
            }

            const responseHeaders = new Headers({
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            });
            const proxiedContentType = proxied.headers.get("content-type");
            if (proxiedContentType) responseHeaders.set("Content-Type", proxiedContentType);
            return new Response(proxied.body, { status: proxied.status, headers: responseHeaders });
        }

        console.info("[vxparser] Live-TV stream proxy response", { streamId, status: upstream.status });
        if (!upstream.ok || !upstream.body) {
            return NextResponse.json(
                { error: "VXParser konnte den Live-TV-Stream nicht öffnen." },
                { status: upstream.status || 502 }
            );
        }
        const headers = new Headers();
        const contentType = upstream.headers.get("content-type");
        if (contentType) headers.set("Content-Type", contentType);
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(upstream.body, { status: 200, headers });
    } catch (error) {
        console.error("[vxparser] Live-TV stream proxy failed", {
            streamId,
            error: error instanceof Error ? error.message : "unknown",
        });
        return NextResponse.json({ error: "VXParser ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
