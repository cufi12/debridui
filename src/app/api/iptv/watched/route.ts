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
        const requestBody = { language: "de", region: "CH", clientVersion: "2.4.0" };
        const rootLegacyUrl = new URL(base);
        rootLegacyUrl.pathname = (rootLegacyUrl.pathname.endsWith("/") ? rootLegacyUrl.pathname.slice(0, -1) : rootLegacyUrl.pathname) + "/addon.watched";
        rootLegacyUrl.search = "";
        const rootResponse = await requestLegacyServer(rootLegacyUrl, requestBody);

        let endpointEntries: string[] = [];
        let serverBase: URL | null = null;
        const rootObject = rootResponse && typeof rootResponse === "object" && !Array.isArray(rootResponse)
            ? rootResponse as Record<string, unknown>
            : null;

        if (rootObject?.type === "server" && Array.isArray(rootObject.addons)) {
            serverBase = new URL("server", rootLegacyUrl);
            endpointEntries = rootObject.addons.filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 2048);
        } else if (rootObject && typeof rootObject.id === "string") {
            // Legacy repositories are returned as ordinary add-on manifests with type="repository".
            // The official client then calls the repository action on the same endpoint.
            if (rootObject.type === "repository") {
                const repositoryUrl = new URL(base);
                repositoryUrl.pathname = (repositoryUrl.pathname.endsWith("/") ? repositoryUrl.pathname.slice(0, -1) : repositoryUrl.pathname) + "/repository.watched";
                repositoryUrl.search = "";
                const repositoryResponse = await requestLegacyServer(repositoryUrl, requestBody);
                if (!Array.isArray(repositoryResponse)) {
                    throw new Error("Das WATCHED-Repository lieferte keine Add-on-Liste.");
                }
                const repoEndpoints = repositoryResponse.flatMap((item) => {
                    if (!item || typeof item !== "object") return [];
                    const addon = item as Record<string, unknown>;
                    const rawEndpoints = Array.isArray(addon.endpoints) ? addon.endpoints : [];
                    return rawEndpoints.filter((endpoint): endpoint is string => typeof endpoint === "string" && endpoint.length > 0 && endpoint.length <= 2048);
                });
                endpointEntries = repoEndpoints.map((endpoint) => new URL(endpoint, base).toString());
            } else {
                endpointEntries = [base.toString()];
            }
        } else {
            throw new Error("Die Adresse liefert weder ein MediaURL-Serverobjekt noch ein gültiges Repository-Add-on.");
        }

        const loaded = await Promise.all(endpointEntries.slice(0, MAX_ADDONS).map(async (entry) => {
            try {
                const addonEndpoint = serverBase ? endpointFromServerEntry(entry, serverBase) : endpointFromServerEntry(entry, base);
                await validateUrl(addonEndpoint);
                const addonUrl = new URL(addonEndpoint);
                addonUrl.pathname = (addonUrl.pathname.endsWith("/") ? addonUrl.pathname.slice(0, -1) : addonUrl.pathname) + "/addon.watched";
                addonUrl.search = "";
                const metadata = await requestLegacyServer(addonUrl, requestBody);
                if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
                const addon = metadata as Record<string, unknown>;
                const actions = Array.isArray(addon.actions) ? addon.actions.filter((a): a is string => typeof a === "string") : [];
                const itemTypes = Array.isArray(addon.itemTypes) ? addon.itemTypes.filter((a): a is string => typeof a === "string") : [];
                const catalogs = Array.isArray(addon.catalogs) ? addon.catalogs as Array<Record<string, unknown>> : [];
                const pages = Array.isArray(addon.pages) ? addon.pages as Array<Record<string, unknown>> : [];
                // Legacy WATCHED add-ons can advertise IPTV as an action rather than
                // exposing itemTypes/catalog metadata. Include that signal or the
                // add-on is silently omitted from the IPTV section below.
                const hasIptvCatalog = actions.includes("iptv") ||
                    itemTypes.includes("iptv") ||
                    catalogs.some((catalog) => Array.isArray(catalog.itemTypes) && catalog.itemTypes.includes("iptv")) ||
                    pages.some((page) => JSON.stringify(page).toLowerCase().includes("iptv"));
                return {
                    id: typeof addon.id === "string" ? addon.id : entry,
                    endpoint: addonEndpoint.toString(),
                    name: localizedText(addon.name) || (typeof addon.id === "string" ? addon.id : entry),
                    description: localizedText(addon.description),
                    version: typeof addon.version === "string" ? addon.version : null,
                    type: hasIptvCatalog ? "iptv" : "mediaurl",
                    supportsIptvAction: actions.includes("iptv") || (actions.includes("catalog") && hasIptvCatalog),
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
            discovered: endpointEntries.length,
            addons: addons.map(({ id, name, description, version, type }) => ({ id, name, description, version, type })),
            iptv,
            note: "Repository- und Add-on-Endpunkte werden über das Legacy-WATCHED-Protokoll geladen. Dynamische Kataloge benötigen gegebenenfalls Signatur- und Task-Verarbeitung.",
        }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "MediaURL-/WATCHED-Repository konnte nicht geladen werden." }, { status: 502 });
    }
}
