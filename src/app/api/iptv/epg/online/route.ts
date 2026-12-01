import { gunzipSync } from "node:zlib";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SOURCES: Record<string, string> = {
    "central-europe": "https://epg.today/free/centraleurope.xml.gz",
};

export async function GET(request: Request) {
    const url = new URL(request.url);
    const region = url.searchParams.get("region") || "central-europe";
    const source = SOURCES[region];
    if (!source) return NextResponse.json({ error: "Diese EPG-Region wird nicht unterstützt." }, { status: 400 });

    try {
        const upstream = await fetch(source, {
            cache: "no-store",
            signal: AbortSignal.timeout(45000),
            headers: { "User-Agent": "DebridUI EPG client", Accept: "application/gzip, application/xml, */*" },
        });
        if (!upstream.ok) {
            return NextResponse.json(
                { error: `Online-EPG-Quelle antwortet mit HTTP ${upstream.status}.` },
                { status: 502 }
            );
        }
        const compressed = Buffer.from(await upstream.arrayBuffer());
        if (compressed.byteLength > 15 * 1024 * 1024) {
            return NextResponse.json({ error: "Die komprimierte EPG-Datei ist zu gross." }, { status: 413 });
        }
        const xml =
            compressed[0] === 0x1f && compressed[1] === 0x8b
                ? gunzipSync(compressed, { maxOutputLength: 120 * 1024 * 1024 })
                : compressed;
        if (xml.byteLength > 120 * 1024 * 1024 || !xml.subarray(0, 2048).toString("utf8").includes("<tv")) {
            return NextResponse.json(
                { error: "Die Online-Quelle hat keine gültige XMLTV-Datei geliefert." },
                { status: 502 }
            );
        }
        return new Response(xml, {
            headers: {
                "Content-Type": "application/xml; charset=utf-8",
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        const message =
            error instanceof Error && error.name === "TimeoutError"
                ? "Zeitüberschreitung beim Online-EPG-Anbieter."
                : "Online-EPG konnte nicht abgerufen oder entpackt werden.";
        return NextResponse.json({ error: message }, { status: 502 });
    }
}
