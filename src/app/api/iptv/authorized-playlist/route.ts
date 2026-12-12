import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PLAYLIST_BYTES = 10 * 1024 * 1024;

function isPublicHttpsUrl(value: string): URL | null {
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password) return null;
        const host = url.hostname.toLowerCase();
        if (
            host === "localhost" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host === "127.0.0.1" ||
            host === "::1" ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)
        ) return null;
        return url;
    } catch {
        return null;
    }
}

export async function GET() {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });

    const source = process.env.IPTV_AUTHORIZED_M3U_URL?.trim();
    if (!source) {
        return NextResponse.json(
            { error: "Es ist noch keine autorisierte M3U-Quelle auf dem Testserver konfiguriert." },
            { status: 503, headers: { "Cache-Control": "no-store" } }
        );
    }
    const url = isPublicHttpsUrl(source);
    if (!url) {
        return NextResponse.json(
            { error: "Die konfigurierte M3U-Quelle muss eine öffentliche HTTPS-Adresse ohne Zugangsdaten in der URL sein." },
            { status: 503, headers: { "Cache-Control": "no-store" } }
        );
    }

    try {
        const upstream = await fetch(url, {
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(20000),
            headers: { Accept: "application/vnd.apple.mpegurl, audio/x-mpegurl, text/plain, */*" },
        });
        if (!upstream.ok) {
            return NextResponse.json(
                { error: `Die autorisierte M3U-Quelle antwortet mit HTTP ${upstream.status}.` },
                { status: 502, headers: { "Cache-Control": "no-store" } }
            );
        }
        const declaredLength = Number(upstream.headers.get("content-length") || 0);
        if (declaredLength > MAX_PLAYLIST_BYTES) {
            return NextResponse.json({ error: "Die M3U-Datei ist größer als 10 MB." }, { status: 413 });
        }
        const sourceText = await upstream.text();
        if (new TextEncoder().encode(sourceText).byteLength > MAX_PLAYLIST_BYTES) {
            return NextResponse.json({ error: "Die M3U-Datei ist größer als 10 MB." }, { status: 413 });
        }
        if (!/^\uFEFF?\s*#EXTM3U(?:\s|$)/i.test(sourceText)) {
            return NextResponse.json({ error: "Die konfigurierte Quelle enthält keine gültige M3U-Playlist." }, { status: 422 });
        }
        return new Response(sourceText, {
            headers: {
                "Content-Type": "audio/x-mpegurl; charset=utf-8",
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return NextResponse.json(
            { error: timedOut ? "Zeitüberschreitung beim Abruf der M3U-Quelle." : "Die M3U-Quelle konnte nicht sicher abgerufen werden." },
            { status: timedOut ? 504 : 502, headers: { "Cache-Control": "no-store" } }
        );
    }
}
