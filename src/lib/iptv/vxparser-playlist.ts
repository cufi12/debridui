type LiveCategory = {
    category_id?: string | number;
    category_name?: string;
};

type LiveStream = {
    stream_id?: string | number;
    name?: string;
    stream_icon?: string;
    epg_channel_id?: string;
    category_id?: string | number;
};

type LiveCatalog = {
    categories: LiveCategory[];
    streams: LiveStream[];
    excludedIds: Set<string>;
    loadedAt: number;
};

// Keep the expensive sidecar catalog in this Node process. Playlist URLs are
// assembled per request because their signed proxy token is user-specific.
const CATALOG_TTL_MS = 5 * 60 * 1000;
let cachedCatalog: LiveCatalog | null = null;
let catalogRefresh: Promise<LiveCatalog> | null = null;

function m3uAttribute(value: unknown): string {
    return String(value ?? "")
        .replace(/["\r\n]/g, " ")
        .trim();
}

async function loadLiveCatalog(): Promise<LiveCatalog> {
    const apiBase = "http://127.0.0.1:8080/player_api.php?username=debridui&password=pass&action=";
    const [categoriesResponse, streamsResponse, auditResponse] = await Promise.all([
        fetch(apiBase + "get_live_categories", {
            cache: "no-store",
            signal: AbortSignal.timeout(25000),
        }),
        fetch(apiBase + "get_live_streams", {
            cache: "no-store",
            signal: AbortSignal.timeout(25000),
        }),
        fetch("http://127.0.0.1:8080/debridui/audit/unplayable", {
            cache: "no-store",
            signal: AbortSignal.timeout(1500),
        }).catch(() => null),
    ]);

    if (!categoriesResponse.ok || !streamsResponse.ok) {
        throw new Error("VXParser konnte die Live-Sender nicht abrufen.");
    }

    const categories = (await categoriesResponse.json()) as LiveCategory[];
    const streams = (await streamsResponse.json()) as LiveStream[];
    if (!Array.isArray(categories) || !Array.isArray(streams) || streams.length === 0) {
        throw new Error("VXParser hat keine Live-Sender geliefert.");
    }

    let excludedIds = new Set<string>();
    if (auditResponse?.ok) {
        try {
            const audit = (await auditResponse.json()) as { channel_ids?: unknown };
            if (Array.isArray(audit.channel_ids)) {
                excludedIds = new Set(
                    audit.channel_ids
                        .filter((id): id is number | string => typeof id === "number" || typeof id === "string")
                        .map((id) => String(id))
                );
            }
        } catch {
            // Keep the full catalog if audit metadata is temporarily unreadable.
        }
    }

    return { categories, streams, excludedIds, loadedAt: Date.now() };
}

function refreshLiveCatalog(): Promise<LiveCatalog> {
    if (!catalogRefresh) {
        catalogRefresh = loadLiveCatalog()
            .then((catalog) => {
                cachedCatalog = catalog;
                return catalog;
            })
            .finally(() => {
                catalogRefresh = null;
            });
    }
    return catalogRefresh;
}

async function getLiveCatalog(): Promise<LiveCatalog> {
    if (cachedCatalog && Date.now() - cachedCatalog.loadedAt < CATALOG_TTL_MS) {
        return cachedCatalog;
    }

    // Serve the last good catalog immediately while refreshing it in the
    // background. A temporary sidecar timeout must not blank the playlist.
    if (cachedCatalog) {
        void refreshLiveCatalog().catch((error) => {
            console.warn("[vxparser] Background catalog refresh failed; keeping last good catalog", error);
        });
        return cachedCatalog;
    }

    // Cold start: there is no safe playlist to serve until the first catalog
    // has been loaded. Concurrent callers share this one refresh operation.
    return refreshLiveCatalog();
}

/**
 * Build a compact live-TV-only playlist. Catalog data is cached for five
 * minutes; stale data remains available while a refresh runs in the background.
 */
export async function createVxParserLivePlaylist(proxyPrefix: string, epgUrl?: string): Promise<string> {
    const { categories, streams, excludedIds } = await getLiveCatalog();

    const categoryNames = new Map<string, string>();
    for (const category of categories) {
        if (category.category_id !== undefined && category.category_name) {
            categoryNames.set(String(category.category_id), category.category_name);
        }
    }
    if (categoryNames.size !== categories.length) {
        const shape = categories.slice(0, 25).map((category) => ({
            keys: Object.keys(category),
            id: category.category_id ?? null,
            name: typeof category.category_name === "string"
                ? category.category_name.slice(0, 80)
                : null,
        }));
        console.warn(
            `[vxparser] category payload mismatch received=${categories.length} usable=${categoryNames.size} sample=${JSON.stringify(shape)}`
        );
    }

    let mappedStreams = 0;
    let unmappedStreams = 0;
    for (const stream of streams) {
        if (categoryNames.has(String(stream.category_id))) mappedStreams += 1;
        else unmappedStreams += 1;
    }
    console.info(
        `[vxparser] playlist category mapping categories=${categoryNames.size} mapped_streams=${mappedStreams} unmapped_streams=${unmappedStreams}`
    );

    const safeEpgUrl = m3uAttribute(epgUrl);
    const lines = [safeEpgUrl ? `#EXTM3U url-tvg="${safeEpgUrl}" x-tvg-url="${safeEpgUrl}"` : "#EXTM3U"];
    for (const stream of streams) {
        const streamId = String(stream.stream_id ?? "").trim();
        const name = m3uAttribute(stream.name);
        if (!/^[A-Za-z0-9_-]+$/.test(streamId) || !name || excludedIds.has(streamId)) continue;

        const group = m3uAttribute(categoryNames.get(String(stream.category_id)) || "Live-TV");
        const epgId = m3uAttribute(stream.epg_channel_id);
        const logo = m3uAttribute(stream.stream_icon);
        lines.push(
            '#EXTINF:-1 tvg-id="' +
                epgId +
                '" tvg-name="' +
                name +
                '" tvg-logo="' +
                logo +
                '" group-title="' +
                group +
                '",' +
                name
        );
        lines.push(proxyPrefix + "live/debridui/pass/" + streamId + ".m3u8");
    }

    if (lines.length === 1) {
        throw new Error("VXParser hat keine gültigen Live-Sender geliefert.");
    }
    return lines.join("\n");
}
