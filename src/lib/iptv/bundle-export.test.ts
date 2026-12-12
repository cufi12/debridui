import { describe, expect, test } from "bun:test";
import { exportBundleM3U } from "./bundle-export";
import type { IPTVChannel } from "./m3u";

const channels: IPTVChannel[] = [
    { id: "one", name: "News", url: "https://streams.example/news.m3u8", group: "News", tvgId: "news.id", logo: "https://img.example/news.png" },
    { id: "two", name: "Invalid", url: "javascript:alert(1)", group: "Other" },
];

describe("exportBundleM3U", () => {
    test("exports valid HTTP(S) channels and optional HTTPS EPG metadata", () => {
        const result = exportBundleM3U(channels, { epgUrl: "https://guide.example/epg.xml" });
        expect(result).toContain('#EXTM3U url-tvg="https://guide.example/epg.xml"');
        expect(result).toContain('#EXTINF:-1 tvg-id="news.id" tvg-logo="https://img.example/news.png" group-title="News",News');
        expect(result).toContain("https://streams.example/news.m3u8");
        expect(result).not.toContain("javascript:");
    });

    test("does not include an insecure EPG URL or empty channels", () => {
        expect(exportBundleM3U([], { epgUrl: "http://guide.example/epg.xml" })).toBe("#EXTM3U\n");
    });

    test("sanitizes metadata newlines and quotes", () => {
        const result = exportBundleM3U([{ ...channels[0], name: 'News\n#EXTINF:-1,"Injected"' }]);
        expect(result.split("\n").filter((line) => line.startsWith("#EXTINF"))).toHaveLength(1);
        expect(result).not.toContain("#EXTINF:-1,\"Injected\"");
    });
});
