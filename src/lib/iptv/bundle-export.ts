import type { IPTVChannel } from "./m3u";

/**
 * Export only valid channel URLs already supplied by the user's playlist.
 * This does not resolve, proxy, refresh, or otherwise alter stream URLs.
 */
export function exportBundleM3U(
    channels: IPTVChannel[],
    options: { epgUrl?: string } = {}
): string {
    const clean = (value: string) => value.replace(/[\r\n"]/g, " ").trim();
    const safeUrl = (value: string, httpsOnly = false): string | null => {
        try {
            const url = new URL(value);
            if (
                (httpsOnly ? url.protocol !== "https:" : !["http:", "https:"].includes(url.protocol)) ||
                url.username ||
                url.password
            ) return null;
            return url.toString();
        } catch {
            return null;
        }
    };
    const epgUrl = options.epgUrl ? safeUrl(options.epgUrl, true) : null;
    const header = epgUrl ? `#EXTM3U url-tvg="${clean(epgUrl)}"` : "#EXTM3U";
    const lines = [header];
    for (const channel of channels) {
        const streamUrl = safeUrl(channel.url);
        if (!streamUrl) continue;
        const name = clean(channel.name) || "Unbenannter Sender";
        const attrs = [
            channel.tvgId ? `tvg-id="${clean(channel.tvgId)}"` : "",
            channel.logo && safeUrl(channel.logo, true) ? `tvg-logo="${clean(safeUrl(channel.logo, true)!)}"` : "",
            channel.group ? `group-title="${clean(channel.group)}"` : "",
        ].filter(Boolean).join(" ");
        lines.push(`#EXTINF:-1${attrs ? ` ${attrs}` : ""},${name}`, streamUrl);
    }
    return `${lines.join("\n")}\n`;
}
