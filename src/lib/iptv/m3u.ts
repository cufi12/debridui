export type IPTVChannel = {
    id: string;
    name: string;
    url: string;
    group: string;
    logo?: string;
    tvgId?: string;
    countryCode?: string;
    language?: string;
};

export function parseM3U(source: string): IPTVChannel[] {
    const lines = source.replace(/^\\uFEFF/, "").split(/\\r?\\n/);
    const channels: IPTVChannel[] = [];
    const urlOccurrences = new Map<string, number>();
    let metadata = "";
    let explicitGroup = "";

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("#EXTINF")) {
            metadata = line;
            explicitGroup = "";
            continue;
        }
        if (line.startsWith("#EXTGRP:")) {
            explicitGroup = line.slice(8).trim();
            continue;
        }
        if (line.startsWith("#") || !/^https?:\/\//i.test(line)) continue;

        const attr = (key: string) => metadata.match(new RegExp(`(?:^|\\s)${key}="([^"]*)"`, "i"))?.[1];
        // Prefer the provider's canonical tvg-name; text after the comma may be a display alias.
        const name = attr("tvg-name")?.trim() || metadata.match(/,(.*)$/)?.[1]?.trim() || new URL(line).hostname;
        const group = attr("group-title") || attr("tvg-group") || explicitGroup || "Weitere Sender";
        const occurrence = (urlOccurrences.get(line) || 0) + 1;
        urlOccurrences.set(line, occurrence);
        // tvg-id is an EPG identifier, not a stream identifier: providers often
        // reuse it across regional/SD/HD variants. Use the actual URL for React
        // keys and favorites so choosing one channel cannot alias another.
        const id = occurrence === 1 ? line : `${line}#${occurrence}`;
        channels.push({
            id,
            name,
            url: line,
            group,
            logo: attr("tvg-logo"),
            tvgId: attr("tvg-id"),
            countryCode: attr("tvg-country") || attr("country") || attr("tvg-country-code"),
            language: attr("tvg-language") || attr("tvg-lang") || attr("language"),
        });
        metadata = "";
        explicitGroup = "";
    }
    return channels;
}
