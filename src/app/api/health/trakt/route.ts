import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
    const clientId = process.env.NEXT_PUBLIC_TRAKT_CLIENT_ID?.trim();

    if (!clientId || clientId.startsWith("__NEXT_PUBLIC_")) {
        return NextResponse.json(
            { configured: false, authorized: false, reason: "missing_client_id" },
            { status: 503 }
        );
    }

    try {
        const response = await fetch("https://api.trakt.tv/movies/trending?limit=1", {
            headers: {
                "Content-Type": "application/json",
                "trakt-api-version": "2",
                "trakt-api-key": clientId,
            },
            cache: "no-store",
        });

        return NextResponse.json(
            {
                configured: true,
                authorized: response.ok,
                status: response.status,
                reason: response.ok
                    ? "ok"
                    : response.status === 401
                      ? "invalid_or_revoked_client_id"
                      : response.status === 403
                        ? "forbidden_or_rate_limited"
                        : "trakt_api_error",
            },
            { status: response.ok ? 200 : 502 }
        );
    } catch {
        return NextResponse.json(
            { configured: true, authorized: false, reason: "network_error" },
            { status: 502 }
        );
    }
}
