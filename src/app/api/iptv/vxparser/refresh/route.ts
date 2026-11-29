import { timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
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

async function updateRun(
    runId: number,
    status: "succeeded" | "failed",
    startedAt: Date,
    errorCode?: string | null
) {
    await db
        .update(vxparserRefreshRuns)
        .set({
            status,
            finishedAt: new Date(),
            durationMs: Math.max(0, Date.now() - startedAt.getTime()),
            errorCode: errorCode ?? null,
        })
        .where(and(eq(vxparserRefreshRuns.id, runId), eq(vxparserRefreshRuns.status, "started")));
    await db
        .execute(
            sql`DELETE FROM vxparser_refresh_runs WHERE id NOT IN (SELECT id FROM vxparser_refresh_runs ORDER BY created_at DESC LIMIT 50)`
        )
        .catch(() => undefined);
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

    let runId: number;
    let startedAt: Date;
    try {
        const [run] = await db
            .insert(vxparserRefreshRuns)
            .values({ status: "started", source: automated ? "github_actions" : "admin" })
            .returning({ id: vxparserRefreshRuns.id, startedAt: vxparserRefreshRuns.startedAt });
        runId = run.id;
        startedAt = run.startedAt;
    } catch {
        return NextResponse.json({ error: "Refresh-Status konnte nicht gespeichert werden." }, { status: 503 });
    }

    try {
        const response = await fetch("http://127.0.0.1:8080/debridui/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ runId }),
            cache: "no-store",
            signal: AbortSignal.timeout(8000),
        });
        const data = await response.json();
        if (!response.ok) {
            await updateRun(runId, "failed", startedAt, `upstream_http_${response.status}`);
            return NextResponse.json(
                { error: data.detail || data.error || "VXParser konnte den Refresh nicht starten." },
                { status: response.status, headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status === "succeeded") {
            await updateRun(runId, "succeeded", startedAt);
            return NextResponse.json(
                { success: true, status: "succeeded", runId },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status === "failed") {
            await updateRun(runId, "failed", startedAt, "refresh_process_failed");
            return NextResponse.json(
                { success: false, status: "failed", runId },
                { status: 502, headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status !== "started" && data.status !== "running") {
            await updateRun(runId, "failed", startedAt, "unexpected_upstream_status");
            return NextResponse.json(
                { error: "VXParser hat keinen laufenden Refresh bestätigt." },
                { status: 502, headers: { "Cache-Control": "no-store" } }
            );
        }
        return NextResponse.json(
            { success: true, status: "running", runId },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch {
        // A timeout is ambiguous: the loopback worker may have accepted the
        // request even though this HTTP request did not receive its response.
        // Keep the run pending and reconcile it through GET using this run ID.
        return NextResponse.json(
            { success: true, status: "running", runId, startCheckPending: true },
            { status: 202, headers: { "Cache-Control": "no-store" } }
        );
    }
}

export async function GET(request: Request) {
    if (!(await hasAccess(request))) {
        return NextResponse.json({ error: "Nicht autorisiert." }, { status: 401 });
    }
    const runIdValue = new URL(request.url).searchParams.get("runId");
    const runId = Number(runIdValue);
    if (!runIdValue || !Number.isSafeInteger(runId) || runId <= 0) {
        return NextResponse.json({ error: "Ungültige Refresh-ID." }, { status: 400 });
    }

    const [run] = await db
        .select()
        .from(vxparserRefreshRuns)
        .where(eq(vxparserRefreshRuns.id, runId))
        .limit(1);
    if (!run) return NextResponse.json({ error: "Refresh-Lauf nicht gefunden." }, { status: 404 });
    if (run.status !== "started") {
        return NextResponse.json(
            { success: true, status: run.status, runId, errorCode: run.errorCode },
            { headers: { "Cache-Control": "no-store" } }
        );
    }

    try {
        const response = await fetch(`http://127.0.0.1:8080/debridui/refresh/status?runId=${runId}`, {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("status_unavailable");
        const data = await response.json();
        if (data.runId !== runId) throw new Error("refresh_id_mismatch");
        if (data.status === "succeeded") {
            await updateRun(runId, "succeeded", run.startedAt);
            return NextResponse.json(
                { success: true, status: "succeeded", runId },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status === "failed") {
            await updateRun(runId, "failed", run.startedAt, "refresh_process_failed");
            return NextResponse.json(
                { success: false, status: "failed", runId },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status === "idle") {
            // Allow a short window for a timed-out POST to finish reaching
            // the bridge before treating the missing in-memory run as lost.
            if (Date.now() - run.startedAt.getTime() < 30_000) {
                return NextResponse.json(
                    { success: true, status: "running", runId, startCheckPending: true },
                    { headers: { "Cache-Control": "no-store" } }
                );
            }
            await updateRun(runId, "failed", run.startedAt, "refresh_state_lost");
            return NextResponse.json(
                { success: false, status: "failed", runId, errorCode: "refresh_state_lost" },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        if (data.status !== "running") {
            await updateRun(runId, "failed", run.startedAt, "unexpected_upstream_status");
            return NextResponse.json(
                { success: false, status: "failed", runId, errorCode: "unexpected_upstream_status" },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        return NextResponse.json(
            { success: true, status: "running", runId },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch {
        if (Date.now() - run.startedAt.getTime() > 30 * 60_000) {
            await updateRun(runId, "failed", run.startedAt, "status_unavailable_timeout");
            return NextResponse.json(
                { success: false, status: "failed", runId, errorCode: "status_unavailable_timeout" },
                { headers: { "Cache-Control": "no-store" } }
            );
        }
        return NextResponse.json(
            { success: true, status: "running", runId, statusCheckUnavailable: true },
            { headers: { "Cache-Control": "no-store" } }
        );
    }
}
