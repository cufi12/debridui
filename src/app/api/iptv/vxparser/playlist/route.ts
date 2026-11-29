import { headers } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
    try {
        const upstream = await fetch(
            "http://127.0.0.1:8080/get.php?username=debridui&password=pass&type=m3u_plus&output=hls",
            {
                cache: "no-store",
                signal: AbortSignal.timeout(30000),
            }
        );
        if (!upstream.ok)
            return NextResponse.json({ error: "VXParser konnte die M3U nicht erstellen." }, { status: 502 });
        const source = (await upstream.text()).replace(/^\uFEFF/, "").trimStart();
        if (!source.startsWith("#EXTM3U"))
            return NextResponse.json({ error: "VXParser hat keine gültige M3U geliefert." }, { status: 502 });

        const { token } = createVxParserToken(session.user.id);
        // Playlist stream URLs must be reachable from outside the Render container.
        // Rewrite loopback and RFC1918 VXParser origins to this authenticated public proxy.
        const publicOrigin = process.env.RENDER_EXTERNAL_URL || request.nextUrl.origin;
        const prefix = new URL(`/api/iptv/vxparser/stream/${token}/`, publicOrigin).toString();
        const privateVxParserOrigin = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::8080)\//gi;
        const privateOriginCount = (source.match(privateVxParserOrigin) || []).length;
        const playlist = source.replace(privateVxParserOrigin, prefix);
        const rewrittenCount = (playlist.match(/\/api\/iptv\/vxparser\/stream\//g) || []).length;
        const remainingPrivateOrigins = (playlist.match(privateVxParserOrigin) || []).length;
        console.info("[vxparser] Playlist proxy rewrite", {
            privateOriginCount,
            rewrittenCount,
            remainingPrivateOrigins,
        });
        if (remainingPrivateOrigins > 0) {
            return NextResponse.json(
                { error: "VXParser hat lokale Stream-Adressen geliefert, die nicht sicher umgeschrieben werden konnten." },
                { status: 502 }
            );
        }

        const lines = playlist.split(/\r?\n/);
        const extinfCount = lines.filter((line) => line.trimStart().startsWith("#EXTINF:")).length;
        const streamUrlCount = lines.filter((line) => /^https?:\/\//i.test(line.trim())).length;
        if (extinfCount === 0 || streamUrlCount === 0) {
            console.error("[vxparser] Generated M3U contains no playable channel entries", {
                extinfCount,
                streamUrlCount,
            });
            return NextResponse.json(
                { error: "VXParser hat eine M3U ohne abspielbare Sender geliefert." },
                { status: 502 }
            );
        }

        return new Response(playlist, {
            headers: {
                "Content-Type": "audio/x-mpegurl; charset=utf-8",
                "Content-Disposition": 'inline; filename="debridui-vxparser.m3u"',
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        console.error("[vxparser] Playlist generation failed", error);
        return NextResponse.json(
            { error: "VXParser ist nicht verfügbar oder VXPARSER_TOKEN_SECRET ist nicht korrekt konfiguriert." },
            { status: 503 }
        );
    }
}
