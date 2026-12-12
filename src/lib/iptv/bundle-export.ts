import type { IPTVChannel } from "./m3u";

/**
 * Export only channel URLs already supplied by the user's authorized playlist.
 * This does not resolve, proxy, refresh, or otherwise alter stream URLs.
 */
export function exportBundleM3U(
    channels: IPTVChannel[],
    options: { bundleName?: string; epgUrl?: string } = {}
): string {
    const clean = (value: string) => value.replace(/[\r\n"]/g, " ").trim();
    const epgUrl = options.epgUrl?.trim();
    const header = ["#EXTM3U"];
    if (epgUrl && /^https:\/\//i.test(epgUrl)) header[0] += ` url-tvg="${clean(epgUrl)}"`;
    const lines = [...header];
    for (const channel of channels) {
        if (!/^https?:\/\//i.test(channel.url)) continue;
        const name = clean(channel.name) || "Unbenannter Sender";
        const attrs = [
            channel.tvgId ? `tvg-id="${clean(channel.tvgId)}"` : "",
            channel.logo && /^https?:\/\//i.test(channel.logo) ? `tvg-logo="${clean(channel.logo)}"` : "",
            channel.group ? `group-title="${clean(channel.group)}"` : "",
        ].filter(Boolean).join(" ");
        lines.push(`#EXTINF:-1${attrs ? ` ${attrs}` : ""},${name}`, channel.url);
    }
    return `${lines.join("\n")}\n`;
}
