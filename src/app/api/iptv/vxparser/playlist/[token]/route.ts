import { type NextRequest, NextResponse } from "next/server";
import { createVxParserLivePlaylist } from "@/lib/iptv/vxparser-playlist";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, context: { params: Promise<{ token: string }> }) {
    const { token } = await context.params;
    if (!verifyVxParserToken(token)) {
        return NextResponse.json({ error: "Ungültiger Playlist-Link." }, { status: 401 });
    }
    try {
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
        console.error("[vxparser] Signed live playlist generation failed", error);
        return NextResponse.json(
            { error: "VXParser ist derzeit nicht verfügbar oder hat keine Live-Sender geliefert." },
            { status: 503 }
        );
    }
}
