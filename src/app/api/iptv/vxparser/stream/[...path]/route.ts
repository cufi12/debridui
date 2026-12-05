import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type NextRequest, NextResponse } from "next/server";
import { decodeVxParserStreamTarget, encodeVxParserStreamTarget, verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isPrivateAddress(address: string): boolean {
    const value = address.toLowerCase().split("%")[0];
    if (isIP(value) === 4) {
        const [a, b] = value.split(".").map(Number);
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            a >= 224 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)
        );
    }
    const mappedIpv4 = value.match(/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/);
    if (mappedIpv4) return isPrivateAddress(mappedIpv4[1]);
    if (isIP(value) === 6) {
        return (
            value === "::" ||
            value === "::1" ||
            value.startsWith("fc") ||
            value.startsWith("fd") ||
            value.startsWith("fe8") ||
            value.startsWith("fe9") ||
            value.startsWith("fea") ||
            value.startsWith("feb") ||
            value.startsWith("ff")
        );
    }
    return true;
}

async function validateTarget(value: string): Promise<URL | null> {
    try {
        const target = new URL(value);
        if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return null;
        const host = target.hostname.replace(/^\[|\]$/g, "");
        if (isIP(host)) return isPrivateAddress(host) ? null : target;
        if (!host || host === "localhost" || host.endsWith(".localhost")) return null;
        const addresses = await lookup(host, { all: true, verbatim: true });
        if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) return null;
        return target;
    } catch {
        return null;
    }
}

function parseLocation(location: string): { url: string; headers: Record<string, string> } | null {
    const [url, ...directives] = location.split("|");
    if (!url) return null;
    const headers: Record<string, string> = {};
    const params = new URLSearchParams(directives.join("|").replace(/\|/g, "&"));
    for (const [key, value] of params) {
        const normalized = key.trim().toLowerCase();
        if (value && value.length <= 2048 && normalized === "user-agent") headers["User-Agent"] = value;
        if (value && value.length <= 2048 && normalized === "referer") headers.Referer = value;
        if (value && value.length <= 2048 && normalized === "origin") headers.Origin = value;
    }
    return { url, headers };
}

function proxyUrl(origin: string, token: string, url: string, headers: Record<string, string>): string {
    const state = encodeVxParserStreamTarget({ url, headers });
    return new URL(`/api/iptv/vxparser/stream/${token}/resource/${state}`, origin).toString();
}

async function fetchPublicTarget(
    initialUrl: string,
    headers: Record<string, string>,
    range: string | null
): Promise<Response | null> {
    let current = initialUrl;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
        const safe = await validateTarget(current);
        if (!safe) return null;
        const requestHeaders = new Headers({ "User-Agent": "Mozilla/5.0", ...headers });
        if (range) requestHeaders.set("Range", range);
        const response = await fetch(safe, {
            headers: requestHeaders,
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(60000),
        });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (!location) return null;
            current = new URL(location, safe).toString();
            continue;
        }
        return response;
    }
    return null;
}

async function serveUpstream(
    request: NextRequest,
    token: string,
    url: string,
    headers: Record<string, string>,
    streamId: string
): Promise<Response> {
    const upstream = await fetchPublicTarget(url, headers, request.headers.get("range"));
    if (!upstream) {
        return NextResponse.json({ error: "Stream-Ziel ist ungültig oder nicht erreichbar." }, { status: 502 });
    }
    if (!upstream.ok || !upstream.body) {
        return NextResponse.json(
            { error: "Der Live-TV-Stream konnte nicht geladen werden." },
            { status: upstream.status || 502 }
        );
    }

    const contentType = upstream.headers.get("content-type") || "";
    const isPlaylist = contentType.toLowerCase().includes("mpegurl") || /\.m3u8(?:$|\?)/i.test(upstream.url || url);
    const candidate = isPlaylist ? await upstream.clone().text() : "";
    if (candidate.trimStart().startsWith("#EXTM3U")) {
        const rewritten = await Promise.all(
            candidate.split(/\r?\n/).map(async (line) => {
                const trimmed = line.trim();
                if (!trimmed) return line;
                if (trimmed.startsWith("#")) {
                    const matches = [...line.matchAll(/URI="([^"]+)"/g)];
                    let result = line;
                    for (const match of matches) {
                        const reference = match[1];
                        if (!reference || /^(data:|skd:)/i.test(reference)) continue;
                        const absolute = new URL(reference, upstream.url || url).toString();
                        const replacement = proxyUrl(request.nextUrl.origin, token, absolute, headers);
                        result = result.replace(`URI="${reference}"`, `URI="${replacement}"`);
                    }
                    return result;
                }
                const absolute = new URL(trimmed, upstream.url || url).toString();
                return proxyUrl(request.nextUrl.origin, token, absolute, headers);
            })
        );
        console.info("[vxparser] Proxied HLS manifest", { streamId, status: upstream.status });
        return new Response(rewritten.join("\n"), {
            status: 200,
            headers: {
                "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    }

    const responseHeaders = new Headers();
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders.set(name, value);
    }
    responseHeaders.set("Cache-Control", "no-store");
    responseHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
    const { path } = await context.params;
    const [token, ...upstreamPath] = path;
    if (!token || !verifyVxParserToken(token) || !upstreamPath.length) {
        return NextResponse.json({ error: "Ungültiger oder fehlender Playlist-Zugriff." }, { status: 401 });
    }

    // Encrypted resource references keep signed CDN URLs and provider headers server-side.
    if (upstreamPath[0] === "resource" && upstreamPath.length === 2) {
        const target = decodeVxParserStreamTarget(upstreamPath[1]);
        if (!target) return NextResponse.json({ error: "Ungültige Stream-Referenz." }, { status: 400 });
        return serveUpstream(request, token, target.url, target.headers, "hls-resource");
    }

    // This capability is restricted to live TV. VOD and management routes stay inaccessible.
    if (
        upstreamPath[0] !== "live" ||
        upstreamPath.length !== 4 ||
        upstreamPath[1] !== "debridui" ||
        upstreamPath[2] !== "pass" ||
        !/^[A-Za-z0-9_-]+\.m3u8$/i.test(upstreamPath[3])
    ) {
        return NextResponse.json({ error: "Nicht unterstützter Live-TV-Stream-Pfad." }, { status: 404 });
    }

    const streamId = upstreamPath[3].replace(/\.m3u8$/i, "");
    console.info("[vxparser] Live-TV stream proxy request", { streamId });
    try {
        const local = await fetch(`http://127.0.0.1:8080/${upstreamPath.map(encodeURIComponent).join("/")}`, {
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(60000),
        });
        if (local.status >= 300 && local.status < 400) {
            const location = local.headers.get("location");
            if (!location) {
                return NextResponse.json({ error: "VXParser hat keine Stream-Adresse geliefert." }, { status: 502 });
            }
            const parsed = parseLocation(location);
            if (!parsed) return NextResponse.json({ error: "Ungültige Stream-Adresse." }, { status: 502 });
            return serveUpstream(request, token, parsed.url, parsed.headers, streamId);
        }
        if (!local.ok || !local.body) {
            return NextResponse.json(
                { error: "VXParser konnte den Live-TV-Stream nicht öffnen." },
                { status: local.status || 502 }
            );
        }
        const headers = new Headers();
        const contentType = local.headers.get("content-type");
        if (contentType) headers.set("Content-Type", contentType);
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(local.body, { status: 200, headers });
    } catch (error) {
        console.error("[vxparser] Live-TV stream proxy failed", {
            streamId,
            error: error instanceof Error ? error.message : "unknown",
        });
        return NextResponse.json({ error: "VXParser ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
