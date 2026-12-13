import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
    try {
        const { token, expiresAt } = createVxParserToken(session.user.id);
        const origin = process.env.RENDER_EXTERNAL_URL || new URL(request.url).origin;
        const playlistUrl = new URL(`/api/iptv/vxparser/external-playlist/${token}`, origin).toString();
        return NextResponse.json({ playlistUrl, expiresAt }, {
            headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
    } catch (error) {
        console.error("[vxparser] External playlist link creation failed", error);
        return NextResponse.json({ error: "Playlist-Link konnte nicht erstellt werden." }, { status: 503 });
    }
}
