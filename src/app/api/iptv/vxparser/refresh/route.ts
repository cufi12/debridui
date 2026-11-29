import { timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db/drizzle";
import { vxparserRefreshRuns } from "@/lib/db/schema";
import { isVxParserAdmin } from "@/lib/iptv/vxparser-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function hasValidAutomationSecret(request: Request): boolean {
    const configured = process.env.VXPARSER_REFRESH_SECRET;
    const supplied = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "");
    if (!configured || !supplied) return false;
    const expected = Buffer.from(configured);
    const actual = Buffer.from(supplied);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function POST(request: Request) {
    const automated = hasValidAutomationSecret(request);
    if (!automated) {
        const session = await auth.api.getSession({ headers: await headers() });
        if (!session) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
        if (!isVxParserAdmin(session.user.email)) {
            return NextResponse.json(
                { error: "Die VXParser-Senderaktualisierung ist nur für freigeschaltete Administratoren verfügbar." },
                { status: 403 }
            );
        }
    }

    const source = automated ? "github_actions" : "admin";
    let runId: number | undefined;
    const startedAt = Date.now();
    try {
        const [run] = await db
            .insert(vxparserRefreshRuns)
            .values({ status: "started", source })
            .returning({ id: vxparserRefreshRuns.id });
        runId = run.id;
    } catch {
        // Keep refresh functional during rollout before the metadata migration is applied.
    }

    try {
        const response = await fetch("http://127.0.0.1:8080/debridui/refresh", {
            method: "POST",
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
        });
        const data = await response.json();
        if (!response.ok) {
            if (runId !== undefined) {
                await db
                    .update(vxparserRefreshRuns)
                    .set({
                        status: "failed",
                        finishedAt: new Date(),
                        durationMs: Date.now() - startedAt,
                        errorCode: `upstream_http_${response.status}`,
                    })
                    .where(eq(vxparserRefreshRuns.id, runId))
                    .catch(() => undefined);
            }
            return NextResponse.json(data, { status: response.status, headers: { "Cache-Control": "no-store" } });
        }
        if (runId !== undefined) {
            await db
                .update(vxparserRefreshRuns)
                .set({
                    status: "succeeded",
                    finishedAt: new Date(),
                    durationMs: Date.now() - startedAt,
                })
                .where(eq(vxparserRefreshRuns.id, runId))
                .catch(() => undefined);
            await db
                .execute(
                    sql`DELETE FROM vxparser_refresh_runs WHERE id NOT IN (SELECT id FROM vxparser_refresh_runs ORDER BY created_at DESC LIMIT 50)`
                )
                .catch(() => undefined);
        }
        return NextResponse.json(data, { status: response.status, headers: { "Cache-Control": "no-store" } });
    } catch {
        if (runId !== undefined) {
            await db
                .update(vxparserRefreshRuns)
                .set({
                    status: "failed",
                    finishedAt: new Date(),
                    durationMs: Date.now() - startedAt,
                    errorCode: "upstream_unavailable",
                })
                .where(eq(vxparserRefreshRuns.id, runId))
                .catch(() => undefined);
        }
        return NextResponse.json({ error: "VXParser ist derzeit nicht verfügbar." }, { status: 503 });
    }
}
