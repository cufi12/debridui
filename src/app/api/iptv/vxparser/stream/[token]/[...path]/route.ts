import { NextResponse } from "next/server";
import { verifyVxParserToken } from "@/lib/iptv/vxparser-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ token: string; path: string[] }> };

const MEDIA_HOSTS = ["vavoo.to", "fu8oefd4v2dvlmaarur6crfp.com"];
const MAX_REDIRECTS = 5;
const MAX_MANIFEST_BYTES = 1024 * 1024;

function isAllowedMediaUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    const allowedHost = MEDIA_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    // Vavoo redirects signed HLS manifests and their child media resources to
    // public edge IPv4 hosts on port 8008. Edge resource paths are not always
    // prefixed with /live, so constrain by public IPv4 + the dedicated media
    // port instead of assuming a particular path. Private and reserved ranges
    // remain blocked.
    const octets = host.split(".").map(Number);
    const isIpv4 = octets.length === 4 && octets.every((part) =>
        Number.isInteger(part) && part >= 0 && part <= 255
    );
    const [a, b] = octets;
    const isPublicIpv4 = isIpv4 &&
        a !== 0 && a !== 10 && a !== 127 && a < 224 &&
        !(a === 100 && b >= 64 && b <= 127) &&
        !(a === 169 && b === 254) &&
        !(a === 172 && b >= 16 && b <= 31) &&
        !(a === 192 && (b === 0 || b === 168)) &&
        !(a === 198 && (b === 18 || b === 19)) &&
        !(a === 203 && b === 0);
    const allowedVavooEdge = isPublicIpv4 && url.port === "8008";
    return (
        (allowedHost || allowedVavooEdge) &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password &&
        (allowedVavooEdge || !url.port || url.port === "80" || url.port === "443")
    );
}

function isLocalVxParserUrl(url: URL): boolean {
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port === "8080";
}

async function fetchWithSafeRedirects(
    startUrl: URL,
    headers: HeadersInit,
    allowLocalStart: boolean
): Promise<{ response: Response; finalUrl: URL }> {
    let current = new URL(startUrl);
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        const allowed = allowLocalStart && redirectCount === 0
            ? isLocalVxParserUrl(current)
            : isAllowedMediaUrl(current);
        if (!allowed) {
            console.warn("[vxparser] Stream proxy rejected redirect target", {
                step: redirectCount,
                host: current.hostname.toLowerCase(),
                port: current.port || "default",
                protocol: current.protocol,
                pathIsLive: current.pathname.toLowerCase().startsWith("/live"),
                hostAllowed: MEDIA_HOSTS.some((domain) => {
                    const host = current.hostname.toLowerCase();
                    return host === domain || host.endsWith(`.${domain}`);
                }),
                ipv4EdgeCandidate: current.hostname.split(".").length === 4,
            });
            throw new Error("Blocked stream redirect target");
        }

        const response = await fetch(current, {
            method: "GET",
            cache: "no-store",
            redirect: "manual",
            headers,
            signal: AbortSignal.timeout(30000),
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) {
            return { response, finalUrl: current };
        }

        const location = response.headers.get("location");
        if (!location || redirectCount === MAX_REDIRECTS) {
            throw new Error("Invalid or excessive stream redirect");
        }
        current = new URL(location, current);
    }
    throw new Error("Excessive stream redirects");
}

function proxiedMediaUrl(requestUrl: string, target: URL): string {
    const proxyUrl = new URL(requestUrl);
    proxyUrl.searchParams.set("target", target.toString());
    return proxyUrl.toString();
}

export async function GET(request: Request, context: RouteContext) {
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
        const requestUrl = new URL(request.url);
        const targetParam = requestUrl.searchParams.get("target");
        if (targetParam && targetParam.length > 4096) {
            return NextResponse.json({ error: "Ungültiges Medienziel." }, { status: 400 });
        }

        const targetUrl = targetParam ? new URL(targetParam) : null;
        const isManifest = targetUrl
            ? targetUrl.pathname.toLowerCase().endsWith(".m3u8")
            : path[3].endsWith(".m3u8");
        if (targetUrl && !isAllowedMediaUrl(targetUrl)) {
            return NextResponse.json({ error: "Nicht erlaubtes Medienziel." }, { status: 403 });
        }

        const startUrl = targetUrl ?? new URL(`http://127.0.0.1:8080/${path.join("/")}`);
        const headers: Record<string, string> = {
            Accept: isManifest
                ? "application/vnd.apple.mpegurl, application/x-mpegURL, */*"
                : "*/*",
            "User-Agent": "Mozilla/5.0",
        };
        const range = request.headers.get("range");
        if (range) headers.Range = range;

        const { response: upstream, finalUrl } = await fetchWithSafeRedirects(
            startUrl,
            headers,
            !targetUrl
        );

        if (!upstream.ok || !upstream.body) {
            console.warn("[vxparser] Stream proxy upstream unavailable", {
                streamId: path[3].replace(/\.(?:m3u8|ts)$/, ""),
                status: upstream.status,
                contentType: upstream.headers.get("content-type") || "unknown",
            });
            return NextResponse.json({ error: "VXParser-Livestream ist nicht verfügbar." }, { status: 502 });
        }

        // Vavoo may return an HLS manifest even when VXParser's legacy
        // catalog exposes the entry as a .ts URL. Detect the actual upstream
        // response, not only the requested filename, or the player receives
        // an HLS playlist mislabeled as a transport-stream resource.
        const upstreamContentType = upstream.headers.get("content-type") || "";
        const isManifestResponse =
            isManifest ||
            finalUrl.pathname.toLowerCase().endsWith(".m3u8") ||
            /(?:mpegurl|vnd\.apple\.mpegurl)/i.test(upstreamContentType);

        if (isManifestResponse) {
            const manifest = await upstream.text();
            if (Buffer.byteLength(manifest) > MAX_MANIFEST_BYTES) {
                return NextResponse.json({ error: "HLS-Wiedergabeliste ist zu groß." }, { status: 502 });
            }
            if (!manifest.trimStart().startsWith("#EXTM3U")) {
                console.warn("[vxparser] Stream proxy received a non-HLS response", {
                    streamId: path[3].replace(/\.(?:m3u8|ts)$/, ""),
                    contentType: upstream.headers.get("content-type") || "unknown",
                    bytes: Buffer.byteLength(manifest),
                });
                return NextResponse.json({ error: "VXParser lieferte keine gültige HLS-Wiedergabeliste." }, { status: 502 });
            }

            let uriCount = 0;
            const proxiedManifest = manifest
                .split(/\r?\n/)
                .map((line) => {
                    const trimmed = line.trim();
                    if (!trimmed) return line;
                    if (trimmed.startsWith("#")) {
                        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
                            const mediaUrl = new URL(uri, finalUrl);
                            uriCount++;
                            return `URI="${proxiedMediaUrl(request.url, mediaUrl)}"`;
                        });
                    }
                    const mediaUrl = new URL(trimmed, finalUrl);
                    uriCount++;
                    return proxiedMediaUrl(request.url, mediaUrl);
                })
                .join("\n");

            console.info("[vxparser] HLS manifest proxied", {
                streamId: path[3].replace(/\.(?:m3u8|ts)$/, ""),
                mediaReferences: uriCount,
            });
            return new Response(proxiedManifest, {
                headers: {
                    "Content-Type": "application/vnd.apple.mpegurl",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                },
            });
        }

        console.info("[vxparser] HLS media resource proxied", {
            streamId: path[3].replace(/\.(?:m3u8|ts)$/, ""),
            status: upstream.status,
            contentType: upstream.headers.get("content-type") || "unknown",
        });
        const responseHeaders = new Headers({
            "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        });
        for (const name of ["content-length", "content-range", "accept-ranges"]) {
            const value = upstream.headers.get(name);
            if (value) responseHeaders.set(name, value);
        }
        return new Response(upstream.body, {
            status: upstream.status,
            headers: responseHeaders,
        });
    } catch (error) {
        console.error("[vxparser] Stream proxy failed", {
            error: error instanceof Error ? error.name : "unknown",
        });
        return NextResponse.json({ error: "VXParser-Livestream ist derzeit nicht erreichbar." }, { status: 502 });
    }
}
