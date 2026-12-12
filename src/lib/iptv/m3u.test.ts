import { describe, expect, test } from "bun:test";
import { parseM3U } from "./m3u";

describe("parseM3U", () => {
    test("preserves channel order, names, groups, logos and EPG ids", () => {
        const source = [
            "#EXTM3U",
            '#EXTINF:-1 tvg-id="de.one" tvg-logo="https://example.com/one.png" group-title="Deutschland",Erster Sender',
            "https://streams.example.com/one.m3u8",
            '#EXTINF:-1 tvg-id="de.two" group-title="Nachrichten",Zweiter Sender',
            "https://streams.example.com/two.m3u8",
        ].join("\r\n");

        expect(parseM3U(source)).toEqual([
            {
                id: "https://streams.example.com/one.m3u8",
                name: "Erster Sender",
                url: "https://streams.example.com/one.m3u8",
                group: "Deutschland",
                logo: "https://example.com/one.png",
                tvgId: "de.one",
                countryCode: undefined,
                language: undefined,
            },
            {
                id: "https://streams.example.com/two.m3u8",
                name: "Zweiter Sender",
                url: "https://streams.example.com/two.m3u8",
                group: "Nachrichten",
                logo: undefined,
                tvgId: "de.two",
                countryCode: undefined,
                language: undefined,
            },
        ]);
    });

    test("accepts UTF-8 BOM and LF line endings", () => {
        const source = "\uFEFF#EXTM3U\n#EXTINF:-1 group-title=\"Albanisch\",Kamm Albabuk\nhttps://streams.example.com/albania.m3u8";
        const channels = parseM3U(source);

        expect(channels).toHaveLength(1);
        expect(channels[0]?.name).toBe("Kamm Albabuk");
        expect(channels[0]?.group).toBe("Albanisch");
    });

    test("keeps repeated stream URLs as separate channel entries", () => {
        const source = [
            "#EXTM3U",
            '#EXTINF:-1 tvg-id="same" group-title="HD",Sender HD',
            "https://streams.example.com/shared.m3u8",
            '#EXTINF:-1 tvg-id="same" group-title="SD",Sender SD',
            "https://streams.example.com/shared.m3u8",
        ].join("\n");

        const channels = parseM3U(source);
        expect(channels.map((channel) => channel.name)).toEqual(["Sender HD", "Sender SD"]);
        expect(channels.map((channel) => channel.id)).toEqual([
            "https://streams.example.com/shared.m3u8",
            "https://streams.example.com/shared.m3u8#2",
        ]);
        expect(channels.map((channel) => channel.group)).toEqual(["HD", "SD"]);
    });

    test("uses EXTGRP when EXTINF has no group-title", () => {
        const source = [
            "#EXTM3U",
            "#EXTGRP:Sport",
            "#EXTINF:-1 tvg-language=\"German\",Sportsender",
            "https://streams.example.com/sport.m3u8",
        ].join("\n");

        const [channel] = parseM3U(source);
        expect(channel?.group).toBe("Sport");
        expect(channel?.language).toBe("German");
    });
});
