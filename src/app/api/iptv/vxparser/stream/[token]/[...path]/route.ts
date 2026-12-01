import { NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ token: string; path: string[] }> };

const MEDIA_HOSTS = ["vavoo.to", "fu8oefd4v2dvlmaarur6crfp.com"];

function isAllowedMediaUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    const allowedHost = MEDIA_HOSTS.some((domain) => host === domain || host.endsWith(`. ${domain}`.replace(" ", "")));
    const octets = host.split(".").map(Number);
    const isIpv4 = octets.length === 4 && octets.every((part) =>
        Number.isInteger(part) && part >= 0 && part <= 255
    );
    const [a, b] = octets;
    const isPublicIpv4 = isIpv4 &&
        a !== 0 && a !== 10 && a !== 127 && a < 224 &&
        !(a === 100 && b >= 64 && b <= 127) &&
        !(a === 169 && b === 254) &&
        !(a === 172 && b >= 16 && b <= 31) &&
        !(a === 192 && (b === 0 || b === 168)) &&
        !(a === 198 && (b === 18 || b === 19)) &&
        !(a === 203 && b === 0);
    const allowedEdge = isPublicIpv4 && url.port === "8008";
    return (allowedHost || allowedEdge) &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username && !url.password &&
        (allowedEdge || !url.port || url.port === "80" || url.port === "443");
}

export async function GET(request: Request, context: RouteContext) {
    const { token, path } = await context.params;
    if (!verifyVxParserToken(token)) {
        return NextResponse.json({ error: "Ungültiger Stream-Link." }, { status: 401 });
    }
    if (
        !Array.isArray(path) ||
        path.length !== 4 ||
        path[0] !== "live" ||
        path[1] !== "debridui" ||
        path[2] !== "pass" ||
        !/^[A-Za-z0-9_-]+\\.(?:m3u8|ts)$/.test(path[3])
    ) {
        return NextResponse.json({ error: "Ungültiger VXParser-Streampfad." }, { status: 400 });
    }

    const streamId = path[3].replace(/\\.(?:m3u8|ts)$/, "");
    try {
        // Restore the former VLC-compatible hand-off: VXParser resolves the
        // channel, then the browser/VLC follows Vavoo's own media redirect.
        // Do not fetch and rewrite HLS manifests or proxy their segment URLs.
        const upstream = await fetch(`http://127.0.0.1:8080/${path.join("/")}`, {
            method: "GET",
            cache: "no-store",
            redirect: "manual",
            headers: { Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*", "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(30000),
        });

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
            const location = upstream.headers.get("location");
            if (!location) {
                console.warn("[vxparser] VLC handoff missing redirect target", { streamId, status: upstream.status });
                return NextResponse.json({ error: "VXParser hat keine Stream-Weiterleitung geliefert." }, { status: 502 });
            }
            const target = new URL(location, "http://127.0.0.1:8080");
            if (!isAllowedMediaUrl(target)) {
                console.warn("[vxparser] VLC handoff rejected redirect target", {
                    streamId, host: target.hostname.toLowerCase(), protocol: target.protocol,
                });
                return NextResponse.json({ error: "VXParser hat ein nicht erlaubtes Stream-Ziel geliefert." }, { status: 502 });
            }
            console.info("[vxparser] VLC direct media handoff", {
                streamId, status: upstream.status, targetHost: target.hostname.toLowerCase(),
            });
            return NextResponse.redirect(target, 302);
        }

        if (!upstream.ok || !upstream.body) {
            console.warn("[vxparser] VLC handoff upstream unavailable", {
                streamId, status: upstream.status,
                contentType: upstream.headers.get("content-type") || "unknown",
            });
            return NextResponse.json({ error: "VXParser-Livestream ist nicht verfügbar." }, { status: 502 });
        }

        const headers = new Headers({
            "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        });
        return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
        console.error("[vxparser] VLC handoff failed", {
            streamId, error: error instanceof Error ? error.name : "unknown",
        });
        return NextResponse.json({ error: "VXParser-Livestream ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
