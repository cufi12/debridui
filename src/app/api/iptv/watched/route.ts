import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { NextResponse, type NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 256 * 1024;
const MAX_ADDONS = 60;
const MAX_DEPTH = 3;

function isPublicIp(address: string): boolean {
    const version = isIP(address);
    if (version === 4) {
        const [a, b] = address.split(".").map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
            (a === 198 && (b === 18 || b === 19)));
    }
    if (version === 6) {
        const ip = address.toLowerCase();
        return (ip.startsWith("2") || ip.startsWith("3")) && !ip.startsWith("::ffff:");
    }
    return false;
}

async function validateUrl(url: URL): Promise<void> {
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Nur öffentliche HTTPS-Adressen ohne Zugangsdaten sind erlaubt.");
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new Error("Lokale Adressen sind nicht erlaubt.");
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) throw new Error("Die Zieladresse ist nicht öffentlich erreichbar.");
}

async function requestJson(initial: URL, body?: unknown): Promise<unknown> {
    let target = new URL(initial);
    for (let redirects = 0; redirects <= 3; redirects++) {
        await validateUrl(target);
        const response = await fetch(target, {
            method: body === undefined ? "GET" : "POST",
            headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: "manual",
            cache: "no-store",
            signal: AbortSignal.timeout(12000),
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get("location");
            if (!location || redirects === 3) throw new Error("Zu viele Weiterleitungen.");
            target = new URL(location, target);
            continue;
        }
        if (!response.ok) throw new Error("WATCHED-Server antwortet mit HTTP " + response.status + ".");
        const length = Number(response.headers.get("content-length") || 0);
        if (length > MAX_BODY) throw new Error("WATCHED-Antwort ist zu gross.");
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw new Error("WATCHED-Antwort ist zu gross.");
        try { return JSON.parse(text); } catch { throw new Error("WATCHED-Server lieferte kein gültiges JSON."); }
    }
    throw new Error("Weiterleitung fehlgeschlagen.");
}

function localizedText(value: unknown): string | null {\n    if (typeof value === "string") return value;\n    if (value && typeof value === "object") {\n        const translations = value as Record<string, unknown>;\n        for (const language of ["de", "en", "en-US"]) {\n            if (typeof translations[language] === "string") return translations[language] as string;\n        }\n        const first = Object.values(translations).find((entry) => typeof entry === "string");\n        return typeof first === "string" ? first : null;\n    }\n    return null;\n}\n\nfunction addonUrl(base: URL, id: string): URL {
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(id)) throw new Error("Ungültige Add-on-ID.");
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/$/, "") + "/" + id + "/addon.watched";
    url.search = "";
    return url;
}

export async function GET(request: NextRequest) {
    const raw = request.nextUrl.searchParams.get("url") || "https://addons.watched.com";
    let base: URL;
    try {
        base = new URL(raw);
        if (base.pathname === "/") base.pathname = "";
        await validateUrl(base);
    } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "Ungültige Repository-Adresse." }, { status: 400 });
    }

    try {
        const discovered = await requestJson(new URL(base.toString().replace(/\/$/, "") + "/addon.watched"));
        if (!discovered || typeof discovered !== "object" || !Array.isArray((discovered as { addons?: unknown }).addons)) {
            return NextResponse.json({ error: "Diese Adresse ist kein unterstütztes WATCHED-Repository (addon.watched discovery fehlt)." }, { status: 422 });
        }
        const ids = (discovered as { addons: unknown[] }).addons.filter((id): id is string => typeof id === "string").slice(0, MAX_ADDONS);
        const addons: Array<Record<string, unknown>> = [];
        const seen = new Set<string>();

        async function loadAddon(id: string, depth: number): Promise<void> {
            if (seen.has(id) || addons.length >= MAX_ADDONS || depth > MAX_DEPTH) return;
            seen.add(id);
            const metadata = await requestJson(addonUrl(base, id), { language: "de", region: "CH" });
            if (!metadata || typeof metadata !== "object") return;
            const addon = metadata as Record<string, unknown>;
            addons.push({ ...addon, repositoryId: id });
            if (addon.type === "repository") {
                const repositoryActionUrl = new URL(addonUrl(base, id).toString().replace(/addon\\.watched$/, "repository.watched"));
                const repositoryResult = await requestJson(repositoryActionUrl, { language: "de", region: "CH" }).catch(() => null);
                if (Array.isArray(repositoryResult)) {
                    for (const child of repositoryResult) {
                        if (child && typeof child === "object") {
                            const childAddon = child as Record<string, unknown>;
                            const childId = typeof childAddon.id === "string" ? childAddon.id : "";
                            if (childId) await loadAddon(childId, depth + 1).catch(() => undefined);
                        }
                    }
                }
            }
        }

        await Promise.all(ids.map((id) => loadAddon(id, 0).catch(() => undefined)));
        const iptv = addons.filter((addon) => addon.type === "iptv").map((addon) => ({
            id: addon.id,
            name: addon.name,
            description: addon.description,
            version: addon.version,
            playlistUrl: typeof addon.playlistUrl === "string" ? addon.playlistUrl : null,
            supportsIptvAction: Array.isArray(addon.actions) && addon.actions.includes("iptv"),
            metadataUrl: addon.metadata && typeof addon.metadata === "object" ? (addon.metadata as Record<string, unknown>).url : null,
        }));
        return NextResponse.json({
            repository: { url: base.toString(), name: "WATCHED Repository" },
            discovered: ids.length,
            addons: addons.map(({ id, name, description, version, type }) => ({ id, name, description, version, type })),
            iptv,
            note: "WATCHED-IPTV-Add-ons können eine Playlist-URL oder eine authentifizierte iptv-Aktion anbieten. Dynamische Aktionen werden nicht ohne dokumentierte Signatur-/Task-Unterstützung aufgerufen.",
        }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "WATCHED-Repository konnte nicht geladen werden." }, { status: 502 });
    }
}
