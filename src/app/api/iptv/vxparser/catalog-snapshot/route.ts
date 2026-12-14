import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db/drizzle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(request: Request): boolean {
    const expectedValue = process.env.VXPARSER_REFRESH_SECRET;
    const suppliedValue = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "");
    if (!expectedValue || !suppliedValue) return false;
    const expected = Buffer.from(expectedValue);
    const supplied = Buffer.from(suppliedValue);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export async function GET(request: Request) {
    if (!authorized(request)) return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    try {
        const result = await db.execute(sql`SELECT
            encode(snapshot, 'base64') AS snapshot,
            compressed_bytes, channel_count, hls_count, legacy_count, created_at
            FROM vxparser_catalog_snapshot WHERE id = 1`);
        const row = result[0] as {
            snapshot: string;
            compressed_bytes: number;
            channel_count: number;
            hls_count: number;
            legacy_count: number;
            created_at: string;
        } | undefined;
        if (!row) return NextResponse.json({ available: false }, { status: 404, headers: { "Cache-Control": "no-store" } });
        return NextResponse.json({ available: true, ...row }, { headers: { "Cache-Control": "no-store" } });
    } catch {
        return NextResponse.json({ error: "VXParser-Katalogspeicher ist nicht verfügbar." }, { status: 503 });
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
    const item = payload as Record<string, unknown>;
    const snapshot = item?.snapshot;
    const channelCount = item?.channel_count;
    const hlsCount = item?.hls_count;
    const legacyCount = item?.legacy_count;
    if (
        typeof snapshot !== "string" ||
        snapshot.length < 1 ||
        snapshot.length > 48 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(snapshot) ||
        !Number.isSafeInteger(channelCount) || (channelCount as number) < 1 ||
        !Number.isSafeInteger(hlsCount) || (hlsCount as number) < 0 ||
        !Number.isSafeInteger(legacyCount) || (legacyCount as number) < 0
    ) {
        return NextResponse.json({ error: "Ungültiger Katalog-Snapshot." }, { status: 400 });
    }
    try {
        await db.execute(sql`INSERT INTO vxparser_catalog_snapshot
            (id, snapshot, compressed_bytes, channel_count, hls_count, legacy_count, created_at)
            VALUES (1, decode(${snapshot}, 'base64'), octet_length(decode(${snapshot}, 'base64')),
                ${channelCount as number}, ${hlsCount as number}, ${legacyCount as number}, now())
            ON CONFLICT (id) DO UPDATE SET
                snapshot = EXCLUDED.snapshot,
                compressed_bytes = EXCLUDED.compressed_bytes,
                channel_count = EXCLUDED.channel_count,
                hls_count = EXCLUDED.hls_count,
                legacy_count = EXCLUDED.legacy_count,
                created_at = now()`);
        return NextResponse.json({ success: true, channel_count: channelCount, hls_count: hlsCount });
    } catch {
        return NextResponse.json({ error: "VXParser-Katalog konnte nicht gespeichert werden." }, { status: 503 });
    }
}
