import { describe, expect, test } from "bun:test";
import { parseBundleManifest } from "./bundle-manifest";

const valid = {
    schemaVersion: 1,
    id: "public-demo",
    name: "Public Demo",
    sources: [{
        id: "demo-ch",
        name: "Demo Channels",
        type: "m3u",
        playlistUrl: "https://example.org/demo.m3u",
    }],
};

describe("parseBundleManifest", () => {
    test("accepts a declarative HTTPS M3U bundle", () => {
        expect(parseBundleManifest(valid).sources).toHaveLength(1);
    });

    test("rejects executable or unknown manifest fields", () => {
        expect(() => parseBundleManifest({ ...valid, installScript: "run()" })).toThrow();
    });

    test("rejects credentials embedded in source URLs", () => {
        const value = structuredClone(valid);
        value.sources[0].playlistUrl = "https://user:pass@example.org/demo.m3u";
        expect(() => parseBundleManifest(value)).toThrow();
    });

    test("rejects local and private IPv4 destinations", () => {
        for (const host of ["http://127.0.0.1/list.m3u", "https://192.168.1.10/list.m3u", "https://10.0.0.4/list.m3u"]) {
            const value = structuredClone(valid);
            value.sources[0].playlistUrl = host;
            expect(() => parseBundleManifest(value)).toThrow();
        }
    });

    test("rejects duplicate source IDs", () => {
        const value = structuredClone(valid);
        value.sources.push({ ...value.sources[0] });
        expect(() => parseBundleManifest(value)).toThrow();
    });
});
