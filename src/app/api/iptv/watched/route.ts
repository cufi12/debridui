import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { NextResponse, type NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 256 * 1024;
const MAX_ADDONS = 60;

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
    if (url.protocol !== "https:" || url.username || url.password) {
        throw new Error("Nur öffentliche HTTPS-Adressen ohne Zugangsdaten sind erlaubt.");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
        throw new Error("Lokale Adressen sind nicht erlaubt.");
    }
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
        throw new Error("Die Zieladresse ist nicht öffentlich erreichbar.");
    }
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
        if (!response.ok) throw new Error("MediaURL-Server antwortet mit HTTP " + response.status + ".");
        const length = Number(response.headers.get("content-length") || 0);
        if (length > MAX_BODY) throw new Error("MediaURL-Antwort ist zu gross.");
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw new Error("MediaURL-Antwort ist zu gross.");
        try { return JSON.parse(text); } catch { throw new Error("MediaURL-Server lieferte kein gültiges JSON."); }
    }
    throw new Error("Weiterleitung fehlgeschlagen.");
}


async function requestLegacyServer(initial: URL, body: unknown): Promise<unknown> {
    const target = new URL(initial);
    target.searchParams.set("data", JSON.stringify(body));
    await validateUrl(target);
    const response = await fetch(target, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "MediaURL/2" },
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error("MediaURL-Server antwortet mit HTTP " + response.status + ".");
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_BODY) throw new Error("MediaURL-Antwort ist zu gross.");
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY) throw new Error("MediaURL-Antwort ist zu gross.");
    try { return JSON.parse(text); } catch { throw new Error("MediaURL-Server lieferte kein gültiges JSON."); }
}

function actionUrl(endpoint: URL, action: string): URL {
    const url = new URL(endpoint);
    url.pathname = url.pathname.replace(/\/(?:mediaurl(?:-[a-z-]+)?\.json|addon\.watched)$/, "").replace(/\/$/, "");
    url.pathname += action === "addon" ? "/mediaurl.json" : "/mediaurl-" + action + ".json";
    url.search = "";
    return url;
}

function localizedText(value: unknown): string | null {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
        const translations = value as Record<string, unknown>;
        for (const language of ["de", "en", "en-US"]) {
            if (typeof translations[language] === "string") return translations[language] as string;
        }
        const first = Object.values(translations).find((entry) => typeof entry === "string");
        return typeof first === "string" ? first : null;
    }
    return null;
}

function endpointFromServerEntry(entry: string, serverUrl: URL): URL {
    const resolved = new URL(entry, serverUrl);
    resolved.pathname = resolved.pathname
        .replace(/\/(?:mediaurl(?:-[a-z-]+)?\.json|addon\.watched)$/, "")
        .replace(/\/$/, "");
    resolved.search = "";
    resolved.hash = "";
    return resolved;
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
        // MediaURL servers return endpoint URLs (not addon IDs). Resolve them
        // relative to the SDK's /server base path, then request each addon manifest.
        const requestBody = { language: "de", region: "CH", clientVersion: "2.0.0" };
        let server: unknown;
        const legacyServerUrl = new URL(base);
        legacyServerUrl.pathname = (legacyServerUrl.pathname.endsWith("/") ? legacyServerUrl.pathname.slice(0, -1) : legacyServerUrl.pathname) + "/addon.watched";
        legacyServerUrl.search = "";
        try {
            // Official MediaURL client legacy discovery route:
            // GET /addon.watched?data=<serialized AddonRequest>
            server = await requestLegacyServer(legacyServerUrl, requestBody);
        } catch {
            // Newer repositories use POST /mediaurl.json.
            server = await requestJson(actionUrl(base, "addon"), requestBody);
        }

        if (!server || typeof server !== "object" ||
            (server as { type?: unknown }).type !== "server" ||
            !Array.isArray((server as { addons?: unknown }).addons)) {
            return NextResponse.json({ error: "Die Adresse liefert keine gültige MediaURL-/WATCHED-Serverliste." }, { status: 422 });
        }

        const serverUrl = new URL("server", base.toString().endsWith("/") ? base : new URL(base.toString() + "/"));
        const entries = (server as { addons: unknown[] }).addons
            .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 2048)
            .slice(0, MAX_ADDONS);

        const loaded = await Promise.all(entries.map(async (entry) => {
            try {
                const addonEndpoint = endpointFromServerEntry(entry, serverUrl);
                await validateUrl(addonEndpoint);
                const metadata = await requestJson(actionUrl(addonEndpoint, "addon"), {
                    language: "de",
                    region: "CH",
                    clientVersion: "2.0.0",
                });
                if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
                const addon = metadata as Record<string, unknown>;
                const actions = Array.isArray(addon.actions) ? addon.actions.filter((a): a is string => typeof a === "string") : [];
                const itemTypes = Array.isArray(addon.itemTypes) ? addon.itemTypes.filter((a): a is string => typeof a === "string") : [];
                const catalogs = Array.isArray(addon.catalogs) ? addon.catalogs as Array<Record<string, unknown>> : [];
                const pages = Array.isArray(addon.pages) ? addon.pages as Array<Record<string, unknown>> : [];
                const hasIptvCatalog = itemTypes.includes("iptv") ||
                    catalogs.some((catalog) => Array.isArray(catalog.itemTypes) && catalog.itemTypes.includes("iptv")) ||
                    pages.some((page) => JSON.stringify(page).toLowerCase().includes("iptv"));
                return {
                    id: typeof addon.id === "string" ? addon.id : entry,
                    endpoint: addonEndpoint.toString(),
                    name: localizedText(addon.name) || (typeof addon.id === "string" ? addon.id : entry),
                    description: localizedText(addon.description),
                    version: typeof addon.version === "string" ? addon.version : null,
                    type: hasIptvCatalog ? "iptv" : "mediaurl",
                    supportsIptvAction: actions.includes("catalog") && hasIptvCatalog,
                    actions,
                    itemTypes,
                    catalogs: catalogs.map((catalog) => ({
                        id: typeof catalog.id === "string" ? catalog.id : "",
                        name: localizedText(catalog.name),
                        itemTypes: Array.isArray(catalog.itemTypes) ? catalog.itemTypes.filter((v): v is string => typeof v === "string") : [],
                    })),
                };
            } catch {
                return null;
            }
        }));

        const addons = loaded.filter((addon): addon is NonNullable<typeof addon> => addon !== null);
        const iptv = addons.filter((addon) => addon.type === "iptv");
        return NextResponse.json({
            repository: { url: base.toString(), name: "MediaURL / WATCHED Repository" },
            discovered: entries.length,
            addons: addons.map(({ id, name, description, version, type }) => ({ id, name, description, version, type })),
            iptv,
            note: "Add-on-Endpunkte werden gemäss MediaURL-Client relativ zu /server aufgelöst. Katalog-Aktionen benötigen den gültigen MediaURL-Signaturwert des Clients.",
        }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "MediaURL-/WATCHED-Repository konnte nicht geladen werden." }, { status: 502 });
    }
}
