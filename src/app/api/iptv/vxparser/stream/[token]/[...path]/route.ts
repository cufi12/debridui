import { NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ token: string; path: string[] }> };

/**
 * Resolve a signed DebridUI VXParser stream URL through the local VxParser
 * service. Only the fixed internal live path is accepted; arbitrary proxy
 * targets and caller-supplied query strings are never forwarded.
 */
export async function GET(_request: Request, context: RouteContext) {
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

    try {
        const upstream = await fetch(`http://127.0.0.1:8080/${path.join("/")}`, {
            method: "GET",
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(30000),
        });

        if (upstream.status >= 300 && upstream.status < 400) {
            const location = upstream.headers.get("location");
            if (!location) {
                return NextResponse.json({ error: "VXParser lieferte kein Streamziel." }, { status: 502 });
            }
            let target: URL;
            try {
                target = new URL(location);
            } catch {
                return NextResponse.json({ error: "Ungültiges Streamziel von VXParser." }, { status: 502 });
            }
            if (target.protocol !== "https:") {
                return NextResponse.json({ error: "Unsicheres Streamziel von VXParser." }, { status: 502 });
            }
            return new Response(null, {
                status: upstream.status,
                headers: {
                    Location: target.toString(),
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        }

        if (!upstream.ok || !upstream.body) {
            console.warn("[vxparser] Stream proxy upstream unavailable", { status: upstream.status });
            return NextResponse.json({ error: "VXParser-Livestream ist nicht verfügbar." }, { status: 502 });
        }

        return new Response(upstream.body, {
            status: upstream.status,
            headers: {
                "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        console.error("[vxparser] Stream proxy failed", {
            error: error instanceof Error ? error.name : "unknown",
        });
        return NextResponse.json({ error: "VXParser-Livestream ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
