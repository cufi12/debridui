import { timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isVxParserAdmin } from "@/lib/iptv/vxparser-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function hasValidAutomationSecret(request: Request): boolean {
    const configured = process.env.VXPARSER_REFRESH_SECRET;
    const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!configured || !supplied) return false;
    const expected = Buffer.from(configured);
    const actual = Buffer.from(supplied);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function hasAccess(request: Request): Promise<boolean> {
    if (hasValidAutomationSecret(request)) return true;
    const session = await auth.api.getSession({ headers: await headers() });
    return Boolean(session && isVxParserAdmin(session.user.email));
}

export async function GET(request: Request) {
    if (!(await hasAccess(request))) {
        return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    }
    try {
        const response = await fetch("http://127.0.0.1:8080/debridui/audit/status", {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
        });
        const data = await response.json();
        return NextResponse.json(data, {
            status: response.status,
            headers: { "Cache-Control": "no-store" },
        });
    } catch {
        return NextResponse.json({ error: "Audit-Status derzeit nicht verfügbar." }, { status: 503 });
    }
}

export async function POST(request: Request) {
    if (!(await hasAccess(request))) {
        return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    }
    let batchSize = 25;
    try {
        const payload = await request.json();
        if (payload?.batchSize !== undefined) batchSize = payload.batchSize;
    } catch {
        // An empty body uses the conservative default batch size.
    }
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 50) {
        return NextResponse.json({ error: "batchSize muss zwischen 1 und 50 liegen." }, { status: 400 });
    }
    try {
        const response = await fetch("http://127.0.0.1:8080/debridui/audit/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ batchSize }),
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
        });
        const data = await response.json();
        return NextResponse.json(data, {
            status: response.status,
            headers: { "Cache-Control": "no-store" },
        });
    } catch {
        return NextResponse.json({ error: "Audit-Abschnitt konnte nicht gestartet werden." }, { status: 503 });
    }
}
