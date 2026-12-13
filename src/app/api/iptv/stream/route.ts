import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isPublicAddress(ip: string): boolean {
    const version = isIP(ip);
    if (version === 4) {
        const p = ip.split(".").map(Number);
        if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
        const [a, b] = p;
        return !(
            a === 0 ||
            a === 10 ||
            a === 127 ||
            a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && (b === 0 || b === 168)) ||
            (a === 198 && (b === 18 || b === 19))
        );
    }
    if (version === 6) {
        const value = ip.toLowerCase();
        return value.startsWith("2") || value.startsWith("3");
    }
    return false;
}

async function validateTarget(url: URL): Promise<void> {
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error("Nur HTTP- und HTTPS-Streams sind erlaubt.");
    if (url.username || url.password) throw new Error("Zugangsdaten im URL-Host sind nicht erlaubt.");
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local"))
        throw new Error("Lokale Netzwerkadressen sind nicht erlaubt.");
    const version = isIP(hostname);
    const addresses = version ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address)))
        throw new Error("Die Stream-Adresse ist nicht öffentlich erreichbar oder nicht erlaubt.");
}

const PROVIDER_HEADER_ALLOWLIST = new Set(["referer", "origin", "user-agent", "accept", "accept-language"]);

function parseProviderHeaders(raw: string | null): Record<string, string> {
    if (!raw) return {};
    if (raw.length > 12_000) throw new Error("Provider-Header sind zu gross.");
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new Error("Provider-Header sind ungültig.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Provider-Header sind ungültig.");
    }
    const safe: Record<string, string> = {};
    for (const [name, header] of Object.entries(value)) {
        if (
            PROVIDER_HEADER_ALLOWLIST.has(name.toLowerCase()) &&
            typeof header === "string" &&
            header.length <= 4096 &&
            !/[\r\n\0]/.test(header)
        ) {
            safe[name] = header;
        }
    }
    return safe;
}

async function fetchUpstream(
    initial: URL,
    range: string | null,
    providerHeaders: Record<string, string>
): Promise<{ response: Response; finalUrl: URL }> {
    let target = new URL(initial);
    for (let redirects = 0; redirects <= 5; redirects++) {
        await validateTarget(target);
        const headers = new Headers({ Accept: "*/*", "User-Agent": "Mozilla/5.0 DebridUI IPTV" });
        for (const [name, value] of Object.entries(providerHeaders)) headers.set(name, value);
        if (range) headers.set("Range", range);
        let response: Response | null = null;
        // Retry transient upstream failures for manifests and media segments.
        // Do not retry 403 here: the VXParser live route can obtain a fresh
        // signed source URL for manifests, while segment URLs cannot be re-resolved.
        for (let attempt = 0; attempt < 3; attempt++) {
            response = await fetch(target, {
                headers,
                cache: "no-store",
                redirect: "manual",
                signal: AbortSignal.timeout(30000),
            });
            if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) break;
            console.warn("[IPTV-PROXY] transient upstream response; retrying", {
                host: target.hostname,
                status: response.status,
                attempt: attempt + 1,
            });
            await response.body?.cancel().catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 250 : 750));
        }
        if (!response) throw new Error("Der IPTV-Anbieter hat keine Antwort geliefert.");
        if (![301, 302, 303, 307, 308].includes(response.status)) return { response, finalUrl: target };
        const location = response.headers.get("location");
        if (!location || redirects === 5) throw new Error("Zu viele oder ungültige Weiterleitungen des Anbieters.");
        target = new URL(location, target);
    }
    throw new Error("Zu viele Weiterleitungen des Anbieters.");
}

function proxiedUrl(target: URL, providerHeaders: Record<string, string>): string {
    const params = new URLSearchParams({ url: target.toString() });
    if (Object.keys(providerHeaders).length > 0) params.set("headers", JSON.stringify(providerHeaders));
    return "/api/iptv/stream?" + params.toString();
}

export async function GET(request: NextRequest) {
    const raw = request.nextUrl.searchParams.get("url");
    if (!raw) return NextResponse.json({ error: "Stream-URL fehlt." }, { status: 400 });
    let initial: URL;
    try {
        initial = new URL(raw);
        await validateTarget(initial);
    } catch (error) {
        return NextResponse.json(
            { error: error instanceof Error ? error.message : "Ungültige Stream-Adresse." },
            { status: 400 }
        );
    }

    let providerHeaders: Record<string, string>;
    try {
        providerHeaders = parseProviderHeaders(request.nextUrl.searchParams.get("headers"));
    } catch (error) {
        return NextResponse.json(
            { error: error instanceof Error ? error.message : "Ungültige Provider-Header." },
            { status: 400 }
        );
    }

    const requestStartedAt = Date.now();
    try {
        const { response, finalUrl } = await fetchUpstream(initial, request.headers.get("range"), providerHeaders);
        const contentType = response.headers.get("content-type") || "application/octet-stream";
        const isPlaylist = /mpegurl|m3u8/i.test(contentType) || /\.m3u8$/i.test(finalUrl.pathname);
        console.info("[IPTV-PROXY] upstream response", {
            host: finalUrl.hostname,
            status: response.status,
            contentType,
            playlist: isPlaylist,
            range: Boolean(request.headers.get("range")),
            elapsedMs: Date.now() - requestStartedAt,
        });
        if (!response.ok && response.status !== 206) {
            return new Response("IPTV-Anbieter antwortet mit HTTP " + response.status + ".", {
                status: response.status,
            });
        }
        const headers = new Headers({
            "Content-Type": contentType,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        });
        for (const name of ["content-range", "accept-ranges", "content-length"]) {
            const value = response.headers.get(name);
            if (value && !isPlaylist) headers.set(name, value);
        }

        if (isPlaylist) {
            const text = await response.text();
            if (text.length > 2 * 1024 * 1024) return new Response("HLS-Playlist ist zu gross.", { status: 413 });
            console.info("[IPTV-PROXY] playlist parsed", {
                host: finalUrl.hostname,
                bytes: text.length,
                lines: text.split(/\r?\n/).length,
                segmentLines: text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#")).length,
            });
            const rewritten = text
                .split(/\r?\n/)
                .map((line) => {
                    const trimmed = line.trim();
                    if (!trimmed || (trimmed.startsWith("#") && !/URI="([^"]+)"/i.test(trimmed))) return line;
                    if (trimmed.startsWith("#")) {
                        return line.replace(/URI="([^"]+)"/gi, (_match, uri: string) => {
                            if (/^(data:|skd:)/i.test(uri)) return 'URI="' + uri + '"';
                            try {
                                return 'URI="' + proxiedUrl(new URL(uri, finalUrl), providerHeaders) + '"';
                            } catch {
                                return 'URI="' + uri + '"';
                            }
                        });
                    }
                    try {
                        return proxiedUrl(new URL(trimmed, finalUrl), providerHeaders);
                    } catch {
                        return line;
                    }
                })
                .join("\n");
            headers.delete("content-length");
            return new Response(rewritten, { status: 200, headers });
        }

        return new Response(response.body, { status: response.status, headers });
    } catch (error) {
        console.error("[IPTV-PROXY] upstream failed", {
            host: initial.hostname,
            errorName: error instanceof Error ? error.name : "unknown",
            error: error instanceof Error ? error.message : "unknown",
            elapsedMs: Date.now() - requestStartedAt,
        });
        const message =
            error instanceof Error && error.name === "TimeoutError"
                ? "Zeitüberschreitung beim IPTV-Anbieter."
                : error instanceof Error
                  ? error.message
                  : "Der IPTV-Stream konnte nicht geladen werden.";
        // Preserve gateway-timeout semantics so clients and logs can distinguish
        // an upstream timeout from an upstream HTTP failure.
        return new Response(message, {
            status: error instanceof Error && error.name === "TimeoutError" ? 504 : 502,
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
    }
}
