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

function m3uAttribute(value: unknown): string {
    return String(value ?? "")
        .replace(/["\r\n]/g, " ")
        .trim();
}

/**
 * Build a compact live-TV-only playlist from VXParser's Xtream API.
 * The upstream get.php endpoint also includes thousands of VOD entries,
 * which made the full M3U exceed DebridUI's request timeout.
 */
export async function createVxParserLivePlaylist(proxyPrefix: string, epgUrl?: string): Promise<string> {
    const apiBase = "http://127.0.0.1:8080/player_api.php?username=debridui&password=pass&action=";
    const [categoriesResponse, streamsResponse, auditResponse] = await Promise.all([
        fetch(apiBase + "get_live_categories", {
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
        }),
        fetch(apiBase + "get_live_streams", {
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
        }),
        fetch("http://127.0.0.1:8080/debridui/audit/unplayable", {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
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

    // Hide only channels that failed all three manifest/segment audit attempts.
    // Unchecked and transiently failing channels remain available in the playlist.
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

    const categoryNames = new Map<string, string>();
    for (const category of categories) {
        if (category.category_id !== undefined && category.category_name) {
            categoryNames.set(String(category.category_id), category.category_name);
        }
    }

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
