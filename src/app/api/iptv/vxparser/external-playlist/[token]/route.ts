import { NextRequest, NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";
import { createVxParserLivePlaylist } from "@/lib/iptv/vxparser-playlist";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, context: { params: Promise<{ token: string }> }) {
    const { token } = await context.params;
    if (!token || !verifyVxParserToken(token)) {
        return NextResponse.json({ error: "Playlist-Link ungültig oder abgelaufen." }, { status: 401 });
    }
    try {
        const origin = process.env.RENDER_EXTERNAL_URL || request.nextUrl.origin;
        const prefix = new URL(`/api/iptv/vxparser/stream/${token}/`, origin).toString();
        const epgUrl = new URL(`/api/iptv/vxparser/epg/${token}`, origin).toString();
        const playlist = await createVxParserLivePlaylist(prefix, epgUrl);
        return new Response(playlist, {
            headers: {
                "Content-Type": "audio/x-mpegurl; charset=utf-8",
                "Content-Disposition": 'inline; filename="debridui-vxparser-live.m3u"',
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        console.error("[vxparser] External live playlist generation failed", error);
        return NextResponse.json({ error: "VXParser-Playlist ist derzeit nicht verfügbar." }, {
            status: 503,
            headers: { "Cache-Control": "no-store", "Retry-After": "5" },
        });
    }
}
