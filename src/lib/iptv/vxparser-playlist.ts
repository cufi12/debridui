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

import { VXPARSER_INTERNAL_PASSWORD, VXPARSER_INTERNAL_USERNAME, vxParserUrl } from "@/lib/iptv/vxparser-local";

function m3uAttribute(value: unknown): string {
    return String(value ?? "")
        .replace(/["\r\n]/g, " ")
        .trim();
}

/**
 * Build a compact live-TV-only playlist from the local VXParser Xtream API.
 * The upstream get.php endpoint also includes thousands of VOD entries,
 * which made the full M3U exceed DebridUI's request timeout.
 */
export async function createVxParserLivePlaylist(proxyPrefix: string, epgUrl?: string): Promise<string> {
    const [categoriesResponse, streamsResponse] = await Promise.all([
        fetch(vxParserUrl("player_api.php?action=get_live_categories"), {
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
        }),
        fetch(vxParserUrl("player_api.php?action=get_live_streams"), {
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
        }),
    ]);

    if (!categoriesResponse.ok || !streamsResponse.ok) {
        throw new Error("VXParser konnte die Live-Sender nicht abrufen.");
    }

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
        lines.push(proxyPrefix + "live/" + VXPARSER_INTERNAL_USERNAME + "/" + VXPARSER_INTERNAL_PASSWORD + "/" + streamId + ".m3u8");
    }

    if (lines.length === 1) {
        throw new Error("VXParser hat keine gültigen Live-Sender geliefert.");
    }
    return lines.join("\n");
}
