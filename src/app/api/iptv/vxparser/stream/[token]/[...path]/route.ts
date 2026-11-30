import { NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ token: string; path: string[] }> };

export async function GET(_request: Request, context: RouteContext) {
    const { token, path } = await context.params;
    if (!verifyVxParserToken(token)) {
        return NextResponse.json({ error: "Ungültiger Stream-Link." }, { status: 401 });
    }

    if (
        !Array.isArray(path) ||
        path.length !== 4 ||
        path[0] !== "live" ||
        path[1] !== "debridui" ||
        path[2] !== "pass" ||
        !/^[A-Za-z0-9_-]+\.(?:m3u8|ts)$/.test(path[3])
    ) {
        return NextResponse.json({ error: "Ungültiger VXParser-Streampfad." }, { status: 400 });
    }

    try {
        const isManifest = path[3].endsWith(".m3u8");
        const upstream = await fetch(`http://127.0.0.1:8080/${path.join("/")}`, {
            method: "GET",
            cache: "no-store",
            redirect: "follow",
            headers: {
                "Accept": isManifest
                    ? "application/vnd.apple.mpegurl, application/x-mpegURL, */*"
                    : "*/*",
                // Match the user agent used by the successful Vavoo stream probes.
                "User-Agent": "Mozilla/5.0",
            },
            signal: AbortSignal.timeout(30000),
        });

        if (!upstream.ok || !upstream.body) {
            console.warn("[vxparser] Stream proxy upstream unavailable", {
                streamId: path[3].replace(/\.(?:m3u8|ts)$/, ""),
                status: upstream.status,
                contentType: upstream.headers.get("content-type") || "unknown",
            });
            return NextResponse.json({ error: "VXParser-Livestream ist nicht verfügbar." }, { status: 502 });
        }

        const finalUrl = new URL(upstream.url);
        if (finalUrl.protocol !== "https:") {
            console.warn("[vxparser] Stream proxy rejected non-HTTPS final URL");
            return NextResponse.json({ error: "VXParser lieferte ein unsicheres Streamziel." }, { status: 502 });
        }

        if (isManifest) {
            const manifest = await upstream.text();
            if (!manifest.trimStart().startsWith("#EXTM3U")) {
                console.warn("[vxparser] Stream proxy received a non-HLS response", {
                    streamId: path[3].replace(/\.m3u8$/, ""),
                    contentType: upstream.headers.get("content-type") || "unknown",
                    bytes: Buffer.byteLength(manifest),
                });
                return NextResponse.json({ error: "VXParser lieferte keine gültige HLS-Wiedergabeliste." }, { status: 502 });
            }

            let uriCount = 0;
            const absoluteManifest = manifest
                .split(/\r?\n/)
                .map((line) => {
                    const trimmed = line.trim();
                    if (!trimmed) return line;
                    if (trimmed.startsWith("#")) {
                        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
                            uriCount++;
                            return `URI="${new URL(uri, finalUrl).toString()}"`;
                        });
                    }
                    uriCount++;
                    return new URL(trimmed, finalUrl).toString();
                })
                .join("\n");

            console.info("[vxparser] HLS manifest proxied", {
                streamId: path[3].replace(/\.m3u8$/, ""),
                finalHost: finalUrl.hostname,
                bytes: Buffer.byteLength(absoluteManifest),
                mediaReferences: uriCount,
            });
            return new Response(absoluteManifest, {
                headers: {
                    "Content-Type": "application/vnd.apple.mpegurl",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        }

        console.info("[vxparser] HLS media segment proxied", {
            streamId: path[3].replace(/\.ts$/, ""),
            status: upstream.status,
            contentType: upstream.headers.get("content-type") || "unknown",
        });
        return new Response(upstream.body, {
            status: upstream.status,
            headers: {
                "Content-Type": upstream.headers.get("content-type") || "video/mp2t",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        });
    } catch (error) {
        console.error("[vxparser] Stream proxy failed", {
            error: error instanceof Error ? error.name : "unknown",
        });
        return NextResponse.json({ error: "VXParser-Livestream ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
