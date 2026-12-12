import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isVxParserAdmin } from "@/lib/iptv/vxparser-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
    if (!isVxParserAdmin(session.user.email)) {
        return NextResponse.json(
            { error: "VXParser-Verwaltung ist nur für freigeschaltete Administratoren verfügbar." },
            { status: 403 }
        );
    }
    try {
        const response = await fetch("http://127.0.0.1:8080/debridui/catalog/stats", {
            cache: "no-store",
            signal: AbortSignal.timeout(10000),
        });
        const body = await response.json().catch(() => ({}));
        return NextResponse.json(body, {
            status: response.status,
            headers: { "Cache-Control": "no-store" },
        });
    } catch {
        return NextResponse.json({ error: "VXParser ist derzeit nicht verfügbar." }, { status: 503 });
    }
}
