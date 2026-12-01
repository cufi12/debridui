import { headers } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createVxParserLivePlaylist } from "@/lib/iptv/vxparser-playlist";
import { createVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
    try {
        const { token } = createVxParserToken(session.user.id);
        const publicOrigin = process.env.RENDER_EXTERNAL_URL || request.nextUrl.origin;
        const prefix = new URL(`/api/iptv/vxparser/stream/${token}/`, publicOrigin).toString();
        const epgUrl = new URL(`/api/iptv/vxparser/epg/${token}`, publicOrigin).toString();
        const playlist = await createVxParserLivePlaylist(prefix, epgUrl);
        return new Response(playlist, {
            headers: {
                "Content-Type": "audio/x-mpegurl; charset=utf-8",
                "Content-Disposition": 'inline; filename="debridui-vxparser-live.m3u"',
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : "Unbekannter VXParser-Fehler";
        const catalogNotReady = /keine Live-Sender|konnte die Live-Sender nicht abrufen/i.test(reason);

        if (catalogNotReady) {
            // VXParser can return an empty catalog or SQLite "database is locked"
            // while its first sequential DB/M3U8 refresh is still running.
            console.warn("[vxparser] Live catalog is not ready yet; client should retry");
            return NextResponse.json(
                { error: "VXParser baut den Senderkatalog gerade auf. Die erste Initialisierung kann einige Minuten dauern; die Seite versucht automatisch erneut." },
                { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } }
            );
        }

        console.error("[vxparser] Live playlist generation failed", error);
        return NextResponse.json(
            { error: "VXParser ist derzeit nicht verfügbar." },
            { status: 503, headers: { "Cache-Control": "no-store" } }
        );
    }
}
