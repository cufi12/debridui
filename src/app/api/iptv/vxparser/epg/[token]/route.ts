import { NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Serve VXParser's generated XMLTV guide through a signed, read-only URL.
 * The credentials below are the local bridge's fixed internal account only;
 * no upstream Vavoo credentials are exposed to the client.
 */
export async function GET(_request: Request, context: { params: Promise<{ token: string }> }) {
    const { token } = await context.params;
    if (!verifyVxParserToken(token)) {
        return NextResponse.json({ error: "Ungültiger EPG-Link." }, { status: 401 });
    }

    try {
        const upstream = await fetch("http://127.0.0.1:8080/xmltv.php?username=debridui&password=pass", {
            cache: "no-store",
            signal: AbortSignal.timeout(30000),
        });
        if (!upstream.ok || !upstream.body) {
            console.warn("[vxparser] XMLTV endpoint unavailable", { status: upstream.status });
            return NextResponse.json(
                {
                    error:
                        upstream.status === 404
                            ? "VXParser hat noch keine XMLTV-Datei erzeugt."
                            : "VXParser-EPG ist nicht verfügbar.",
                },
                { status: upstream.status === 404 ? 404 : 502 }
            );
        }

        return new Response(upstream.body, {
            headers: {
                "Content-Type": "application/xml; charset=utf-8",
                "Content-Disposition": 'inline; filename="vxparser-epg.xml"',
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        console.error("[vxparser] XMLTV proxy failed", {
            error: error instanceof Error ? error.message : "unknown",
        });
        return NextResponse.json({ error: "VXParser-EPG ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
