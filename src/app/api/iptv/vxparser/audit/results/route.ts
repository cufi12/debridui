import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db/drizzle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(request: Request): boolean {
    const expectedValue = process.env.VXPARSER_REFRESH_SECRET;
    const suppliedValue = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!expectedValue || !suppliedValue) return false;
    const expected = Buffer.from(expectedValue);
    const supplied = Buffer.from(suppliedValue);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export async function GET(request: Request) {
    if (!authorized(request)) return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    try {
        const rows = await db.execute(sql`SELECT channel_id, status, stage, detail, attempts, checked_at
            FROM vxparser_live_audit_results ORDER BY channel_id`);
        return NextResponse.json(
            { results: rows },
            {
                headers: { "Cache-Control": "no-store" },
            }
        );
    } catch {
        return NextResponse.json({ error: "Audit-Ergebnisse derzeit nicht verfügbar." }, { status: 503 });
    }
}

export async function POST(request: Request) {
    if (!authorized(request)) return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    let payload: unknown;
    try {
        payload = await request.json();
    } catch {
        return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
    }
    const results = (payload as { results?: unknown })?.results;
    if (!Array.isArray(results) || results.length < 1 || results.length > 50) {
        return NextResponse.json({ error: "Es sind 1 bis 50 Audit-Ergebnisse erforderlich." }, { status: 400 });
    }
    const allowedStatuses = new Set(["playable", "resolve_failed", "manifest_failed", "segment_failed", "errors"]);
    const safeResults: Array<{
        channel_id: number;
        status: string;
        stage: string | null;
        detail: string | null;
        attempts: number;
    }> = [];
    for (const item of results) {
        if (
            !item ||
            !Number.isSafeInteger(item.channel_id) ||
            item.channel_id < 1 ||
            !allowedStatuses.has(item.status) ||
            !Number.isSafeInteger(item.attempts) ||
            item.attempts < 1 ||
            item.attempts > 3
        ) {
            return NextResponse.json({ error: "Ungültiger Audit-Datensatz." }, { status: 400 });
        }
        const stage = typeof item.stage === "string" ? item.stage.slice(0, 80) : null;
        const detail = typeof item.detail === "string" ? item.detail.slice(0, 120) : null;
        // Store diagnostic labels only; reject URLs, credentials, and arbitrary upstream text.
        if ((stage && !/^[A-Za-z0-9_.-]+$/.test(stage)) || (detail && !/^[A-Za-z0-9 _;:=().-]+$/.test(detail))) {
            return NextResponse.json({ error: "Audit-Details enthalten unzulässige Zeichen." }, { status: 400 });
        }
        safeResults.push({ channel_id: item.channel_id, status: item.status, stage, detail, attempts: item.attempts });
    }
    try {
        for (const item of safeResults) {
            await db.execute(sql`INSERT INTO vxparser_live_audit_results
                (channel_id, status, stage, detail, attempts, checked_at)
                VALUES (${item.channel_id}, ${item.status}, ${item.stage}, ${item.detail}, ${item.attempts}, now())
                ON CONFLICT (channel_id) DO UPDATE SET
                    status = EXCLUDED.status, stage = EXCLUDED.stage, detail = EXCLUDED.detail,
                    attempts = EXCLUDED.attempts, checked_at = now()`);
        }
        return NextResponse.json({ success: true, saved: safeResults.length });
    } catch {
        return NextResponse.json({ error: "Audit-Ergebnisse konnten nicht gespeichert werden." }, { status: 503 });
    }
}
