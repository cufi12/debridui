import { describe, expect, test } from "bun:test";
import { parseBundleManifest } from "./bundle-manifest";

function bundle() {
    return {
        schemaVersion: 1 as const,
        id: "public-demo",
        name: "Public Demo",
        sources: [{
            id: "demo-ch",
            name: "Demo Channels",
            type: "m3u" as const,
            playlistUrl: "https://example.org/demo.m3u",
        }],
    };
}

describe("parseBundleManifest", () => {
    test("accepts a declarative HTTPS M3U bundle", () => {
        expect(parseBundleManifest(bundle()).sources).toHaveLength(1);
    });

    test("rejects executable or unknown manifest fields", () => {
        expect(() => parseBundleManifest({ ...bundle(), installScript: "run()" })).toThrow();
    });

    test("rejects credentials embedded in source URLs", () => {
        const value = bundle();
        value.sources[0].playlistUrl = "https://user:pass@example.org/demo.m3u";
        expect(() => parseBundleManifest(value)).toThrow();
    });

    test("rejects local and private IPv4 destinations", () => {
        for (const host of ["https://127.0.0.1/list.m3u", "https://192.168.1.10/list.m3u", "https://10.0.0.4/list.m3u"]) {
            const value = bundle();
            value.sources[0].playlistUrl = host;
            expect(() => parseBundleManifest(value)).toThrow();
        }
    });

    test("rejects duplicate source IDs", () => {
        const value = bundle();
        value.sources.push({ ...value.sources[0] });
        expect(() => parseBundleManifest(value)).toThrow();
    });
});
