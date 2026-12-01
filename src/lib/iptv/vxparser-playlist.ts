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
    // The VXParser catalog is rebuilt asynchronously after a Render restart.
    // Do not query Xtream while the SQLite refresh is still populating it: that
    // creates a false empty playlist (and can contend with the DB writer).
    const readyDeadline = Date.now() + 75_000;
    let health: { liveTransport?: string; liveReady?: boolean } | null = null;
    while (Date.now() < readyDeadline) {
        const response = await fetch("http://127.0.0.1:8080/debridui/health", {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("VXParser health check failed.");
        health = (await response.json()) as { liveTransport?: string; liveReady?: boolean };
        if (health.liveReady === true) break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (!health?.liveReady) {
        throw new Error("VXParser Live-Katalog wird noch aufgebaut. Bitte gleich erneut laden.");
    }

    const [categoriesResponse, streamsResponse] = await Promise.all([
        fetch(apiBase + "get_live_categories", {
            cache: "no-store",
            signal: AbortSignal.timeout(60000),
        }),
        fetch(apiBase + "get_live_streams", {
            cache: "no-store",
            signal: AbortSignal.timeout(60000),
        }),
    ]);

    if (!healthResponse.ok || !categoriesResponse.ok || !streamsResponse.ok) {
        throw new Error("VXParser konnte die Live-Sender nicht abrufen.");
    }

    if (health.liveTransport !== "hls" && health.liveTransport !== "ts") {
        throw new Error("VXParser meldet keinen unterstützten Live-Transport.");
    }
    const streamExtension = health.liveTransport === "ts" ? "ts" : "m3u8";

    const categories = (await categoriesResponse.json()) as LiveCategory[];
    const streams = (await streamsResponse.json()) as LiveStream[];
    if (!Array.isArray(categories) || !Array.isArray(streams) || streams.length === 0) {
        throw new Error("VXParser hat keine Live-Sender geliefert.");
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
        if (!/^[A-Za-z0-9_-]+$/.test(streamId) || !name) continue;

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
        lines.push(proxyPrefix + "live/debridui/pass/" + streamId + "." + streamExtension);
    }

    if (lines.length === 1) {
        throw new Error("VXParser hat keine gültigen Live-Sender geliefert.");
    }
    return lines.join("\n");
}
