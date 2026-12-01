"use client";

import { get as idbGet, set as idbSet } from "idb-keyval";
import { CalendarDays, Heart, Play, RefreshCw, Tv, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type IPTVChannel, parseM3U } from "@/lib/iptv/m3u";
import { parseXMLTV, type XMLTVProgram } from "@/lib/iptv/xmltv";

const STORAGE_KEY = "debridui-iptv-config";
const FAVORITES_KEY = "debridui-iptv-favorites";
const EPG_CACHE_KEY = "debridui-iptv-epg";
const PLAYLIST_CACHE_KEY = "debridui-iptv-playlist";
const EPG_CACHE_TTL = 6 * 60 * 60 * 1000;

type IPTVConfig = { playlistUrl?: string; epgUrl?: string };

async function fetchIPTVText(url: string): Promise<string> {
    const isInternalVxParser = url === "/api/iptv/vxparser/playlist";
    // VXParser needs several minutes to rebuild its SQLite catalog after a Render restart.
    // Keep retrying the internal playlist endpoint for up to ~6 minutes.
    const attempts = isInternalVxParser ? 12 : 1;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
        let response: Response;
        try {
            const parsedUrl = new URL(url, window.location.origin);
            const isSameOrigin = parsedUrl.origin === window.location.origin;
            const requestUrl =
                url.startsWith("/") || isSameOrigin
                    ? parsedUrl.pathname + parsedUrl.search
                    : "/api/iptv/proxy?url=" + encodeURIComponent(url);
            response = await fetch(requestUrl, { method: "GET", cache: "no-store" });
        } catch (cause) {
            if (!isInternalVxParser || attempt === attempts - 1) throw cause;
            lastError = cause instanceof Error ? cause : new Error("VXParser ist noch nicht erreichbar.");
            await new Promise((resolve) => setTimeout(resolve, 10000));
            continue;
        }

        if (!response.ok) {
            let message = "IPTV-Abruf fehlgeschlagen (HTTP " + response.status + ").";
            try {
                const data = (await response.json()) as { error?: string };
                if (data.error) message = data.error;
            } catch {
                // Keep the HTTP status message when the response is not JSON.
            }
            const error = new Error(message);
            const noLiveChannels = /keine Live-Sender|hat keine Live-Sender/i.test(message);
            if (
                !isInternalVxParser ||
                (!noLiveChannels && ![409, 502, 503].includes(response.status)) ||
                attempt === attempts - 1
            ) {
                throw error;
            }
            lastError = error;
            const retryAfterSeconds = Number(response.headers.get("Retry-After"));
            const retryDelayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                ? Math.min(retryAfterSeconds, 30) * 1000
                : 15000;
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            continue;
        }

        return await response.text();
    }

    throw lastError ?? new Error("VXParser konnte nach dem Neustart nicht rechtzeitig geladen werden.");
}

function getNowNext(channel: IPTVChannel, programs: XMLTVProgram[]) {
    const matching = programs
        .filter((program) => program.channelId === channel.tvgId)
        .sort((a, b) => a.start - b.start);
    const now = Date.now();
    return {
        current: matching.find((program) => program.start <= now && program.stop > now),
        next: matching.find((program) => program.start > now),
    };
}

export default function IPTVPage() {
    const [playlistUrl, setPlaylistUrl] = useState("");
    const [epgUrl, setEpgUrl] = useState("");
    const [channels, setChannels] = useState<IPTVChannel[]>([]);
    const [programs, setPrograms] = useState<XMLTVProgram[]>([]);
    const [favorites, setFavorites] = useState<string[]>([]);
    const [selected, setSelected] = useState<IPTVChannel | null>(null);
    const [filter, setFilter] = useState("Alle");
    const [channelSearch, setChannelSearch] = useState("");
    const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
    const [loading, setLoading] = useState(false);
    const [epgLoading, setEpgLoading] = useState(false);
    const [error, setError] = useState("");
    const [epgMessage, setEpgMessage] = useState("");
    const [epgCacheSaved, setEpgCacheSaved] = useState(false);
    const [configReady, setConfigReady] = useState(false);
    const [showSettings, setShowSettings] = useState(false);
    const autoLoadUrlRef = useRef("");
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const [playerMessage, setPlayerMessage] = useState("Player wird vorbereitet…");

    useEffect(() => {
        try {
            const config = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVConfig;
            const legacyPlaylist = config.playlistUrl === "/api/iptv/playlist";
            const initialPlaylist =
                !config.playlistUrl || legacyPlaylist ? "/api/iptv/vxparser/playlist" : config.playlistUrl;
            setPlaylistUrl(initialPlaylist);
            setEpgUrl(config.epgUrl || "");
            autoLoadUrlRef.current = initialPlaylist;
            if (legacyPlaylist || !config.playlistUrl) {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...config, playlistUrl: initialPlaylist }));
            }
            const localCache = JSON.parse(localStorage.getItem(PLAYLIST_CACHE_KEY) || "null") as {
                url?: string;
                channels?: IPTVChannel[];
            } | null;
            if (
                initialPlaylist !== "/api/iptv/vxparser/playlist" &&
                !legacyPlaylist &&
                localCache?.url === initialPlaylist &&
                Array.isArray(localCache?.channels) &&
                localCache.channels.length
            ) {
                setChannels(localCache.channels);
            }
            setFavorites(JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]"));
            // EPG data is too large for localStorage; keep it in IndexedDB instead.
            try { localStorage.removeItem(EPG_CACHE_KEY); } catch { /* Ignore unavailable storage. */ }
            void idbGet<{ savedAt?: number; programs?: XMLTVProgram[] }>(EPG_CACHE_KEY)
                .then((cached) => {
                    if (cached?.savedAt && Date.now() - cached.savedAt < EPG_CACHE_TTL && Array.isArray(cached.programs)) {
                        setPrograms(cached.programs);
                        setEpgCacheSaved(true);
                    }
                })
                .catch(() => { /* EPG can be loaded again if IndexedDB is unavailable. */ });
        } catch {
            setFavorites([]);
        } finally {
            setConfigReady(true);
        }
    }, []);

    useEffect(() => {
        const savedUrl = autoLoadUrlRef.current.trim();
        if (!configReady || !savedUrl) return;
        let cancelled = false;
        setLoading(true);
        setError("");
        Promise.all([
            idbGet<{ url?: string; channels?: IPTVChannel[] }>(PLAYLIST_CACHE_KEY).catch(() => null),
            Promise.resolve().then(() => {
                try {
                    return JSON.parse(localStorage.getItem(PLAYLIST_CACHE_KEY) || "null") as {
                        url?: string;
                        channels?: IPTVChannel[];
                    } | null;
                } catch {
                    return null;
                }
            }),
        ])
            .then(([idbCache, localCache]) => {
                const cached = idbCache?.url === savedUrl ? idbCache : localCache;
                // The internal VXParser playlist contains short-lived signed stream URLs.
                // Always fetch a fresh copy instead of reusing stale browser-cached URLs.
                if (
                    savedUrl !== "/api/iptv/vxparser/playlist" &&
                    cached?.url === savedUrl &&
                    Array.isArray(cached.channels) &&
                    cached.channels.length
                ) {
                    if (!cancelled) setChannels(cached.channels);
                    return null;
                }
                return fetchIPTVText(savedUrl);
            })
            .then((source) => {
                if (!source || cancelled) return;
                if (cancelled) return;
                const parsed = parseM3U(source);
                if (!parsed.length) throw new Error("Keine Sender gefunden. Bitte M3U-Format und URL prüfen.");
                setChannels(parsed);
                void idbSet(PLAYLIST_CACHE_KEY, { url: savedUrl, channels: parsed });
                try {
                    localStorage.setItem(PLAYLIST_CACHE_KEY, JSON.stringify({ url: savedUrl, channels: parsed }));
                } catch {
                    /* IndexedDB remains the durable cache. */
                }
                const embeddedEpg = source.match(/(?:url-tvg|x-tvg-url)="([^"]+)"/i)?.[1];
                const currentConfig = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVConfig;
                const isVxParserPlaylist = savedUrl === "/api/iptv/vxparser/playlist";
                const effectiveEpg = embeddedEpg && (isVxParserPlaylist || !currentConfig.epgUrl)
                    ? embeddedEpg
                    : currentConfig.epgUrl || "";
                if (effectiveEpg) setEpgUrl(effectiveEpg);
                localStorage.setItem(
                    STORAGE_KEY,
                    JSON.stringify({
                        ...currentConfig,
                        playlistUrl: savedUrl,
                        epgUrl: effectiveEpg,
                    })
                );
            })
            .catch((cause) => {
                if (!cancelled)
                    setError(
                        cause instanceof Error ? cause.message : "Gespeicherte Playlist konnte nicht geladen werden."
                    );
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [configReady]);

    const visible = useMemo(() => {
        const query = channelSearch.trim().toLocaleLowerCase("de");
        return channels.filter((channel) => {
            const matchesFavorite = filter !== "Favoriten" || favorites.includes(channel.id);
            const searchable = [channel.name, channel.group || "", channel.tvgId || ""]
                .join(" ")
                .toLocaleLowerCase("de");
            return matchesFavorite && (!query || searchable.includes(query));
        });
    }, [channels, filter, favorites, channelSearch]);
    const groupedChannels = useMemo(() => {
        const labels = [
            { name: "Albanisch", terms: ["alban", "shqip", "albania"], codes: ["AL"] },
            { name: "German", terms: ["german", "deutsch", "germany", "deu", "deutschland"], codes: ["DE"] },
            { name: "Schweiz", terms: ["schweiz", "swiss", "suisse", "svizzera", "switzerland"], codes: ["CH"] },
            { name: "Türkisch", terms: ["turk", "türk", "turkiye", "türkiye"], codes: [] },
        ];
        const groups = new Map<string, IPTVChannel[]>();
        for (const label of labels) groups.set(label.name, []);
        for (const channel of visible) {
            const groupValue = (channel.group || "").trim().toLocaleUpperCase("de");
            const groupCode = groupValue.match(/(?:^|[^A-Z0-9])(AL|DE|CH)(?=$|[^A-Z0-9])/)?.[1];
            const searchable = [channel.group, channel.name, channel.tvgId || "", channel.countryCode || ""]
                .join(" ")
                .toLocaleLowerCase("de");
            const hasCountryCode = (code: string) =>
                new RegExp(`(^|[^a-z0-9])${code.toLowerCase()}([^a-z0-9]|$)`).test(searchable);
            const match =
                (groupCode ? labels.find((label) => label.codes?.includes(groupCode)) : undefined) ||
                labels.find(
                    (label) =>
                        label.terms.some((term) => searchable.includes(term)) ||
                        (label.codes || []).some(hasCountryCode)
                );
            if (match) {
                groups.get(match.name)?.push(channel);
                continue;
            }
            const providerGroup = (channel.group || "").trim() || "Weitere Sender";
            if (!groups.has(providerGroup)) groups.set(providerGroup, []);
            groups.get(providerGroup)?.push(channel);
        }
        return Array.from(groups.entries()).filter(([, items]) => items.length > 0);
    }, [visible]);

    function saveConfig(nextPlaylist = playlistUrl, nextEpg = epgUrl) {
        const current = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVConfig;
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, playlistUrl: nextPlaylist, epgUrl: nextEpg }));
    }

    async function loadPlaylist() {
        if (
            !/^https?:\/\//i.test(playlistUrl.trim()) &&
            playlistUrl.trim() !== "/api/iptv/playlist" &&
            playlistUrl.trim() !== "/api/iptv/vxparser/playlist"
        ) {
            setError("Bitte eine gültige M3U-URL eingeben.");
            return;
        }
        setLoading(true);
        setError("");
        setSelected(null);
        try {
            const source = await fetchIPTVText(playlistUrl.trim());
            const parsed = parseM3U(source);
            if (!parsed.length) throw new Error("Keine Sender gefunden. Bitte M3U-Format und URL prüfen.");
            setChannels(parsed);
            void idbSet(PLAYLIST_CACHE_KEY, { url: playlistUrl.trim(), channels: parsed });
            try {
                localStorage.setItem(PLAYLIST_CACHE_KEY, JSON.stringify({ url: playlistUrl.trim(), channels: parsed }));
            } catch {
                /* IndexedDB remains the durable cache. */
            }
            const embeddedEpg = source.match(/(?:url-tvg|x-tvg-url)="([^"]+)"/i)?.[1];
            const isVxParserPlaylist = playlistUrl.trim() === "/api/iptv/vxparser/playlist";
            const effectiveEpg = embeddedEpg && (isVxParserPlaylist || !epgUrl) ? embeddedEpg : epgUrl;
            if (effectiveEpg) setEpgUrl(effectiveEpg);
            saveConfig(playlistUrl.trim(), effectiveEpg || "");
        } catch (cause) {
            setError(
                cause instanceof Error
                    ? cause.message
                    : "Playlist konnte nicht geladen werden. Möglicherweise blockiert CORS den Zugriff."
            );
        } finally {
            setLoading(false);
        }
    }

    async function loadEpg() {
        if (!/^https?:\/\//i.test(epgUrl.trim())) {
            setEpgMessage("Bitte zuerst eine gültige XMLTV-URL eintragen.");
            return;
        }
        setEpgLoading(true);
        setEpgMessage("");
        try {
            const source = await fetchIPTVText(epgUrl.trim());
            const parsed = parseXMLTV(source);
            if (!parsed.length) throw new Error("Keine Programmdaten in der XMLTV-Datei gefunden.");
            setPrograms(parsed);
            let cacheSaved = true;
            try {
                await idbSet(EPG_CACHE_KEY, { savedAt: Date.now(), programs: parsed });
            } catch {
                cacheSaved = false;
            }
            setEpgCacheSaved(cacheSaved);
            saveConfig();
            setEpgMessage(cacheSaved
                ? `${parsed.length.toLocaleString("de-CH")} Sendungen geladen und im Browsercache gespeichert.`
                : `${parsed.length.toLocaleString("de-CH")} Sendungen geladen, aber der Browsercache konnte nicht gespeichert werden.`);
        } catch (cause) {
            setEpgMessage(
                cause instanceof Error
                    ? cause.message
                    : "EPG konnte nicht geladen werden. Eventuell blockiert CORS den Zugriff."
            );
        } finally {
            setEpgLoading(false);
        }
    }

    async function loadOnlineEpg() {
        setEpgLoading(true);
        setEpgMessage("Online-EPG für Mitteleuropa wird geladen…");
        try {
            const response = await fetch("/api/iptv/epg/online?region=central-europe", { cache: "no-store" });
            if (!response.ok) {
                const data = (await response.json().catch(() => ({}))) as { error?: string };
                throw new Error(data.error || "Online-EPG konnte nicht geladen werden.");
            }
            const source = await response.text();
            const document = new DOMParser().parseFromString(source, "application/xml");
            if (document.querySelector("parsererror")) throw new Error("Die Online-EPG-Datei ist ungültig.");
            const normalizeName = (value: string) => value.toLocaleLowerCase("de").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
            const channelIds = new Map<string, string>();
            for (const guideChannel of Array.from(document.querySelectorAll("channel"))) {
                const guideId = guideChannel.getAttribute("id");
                if (!guideId) continue;
                const guideNames = Array.from(guideChannel.querySelectorAll("display-name")).map((node) => normalizeName(node.textContent || "")).filter(Boolean);
                const match = channels.find((channel) => [channel.name, channel.tvgId || ""].map(normalizeName).filter(Boolean).some((name) => guideNames.includes(name)));
                if (match) channelIds.set(guideId, match.tvgId || match.id);
            }
            const parsed = parseXMLTV(source).map((program) => ({ ...program, channelId: channelIds.get(program.channelId) || program.channelId }));
            if (!parsed.length) throw new Error("Die Online-EPG-Datei enthält keine Programmdaten.");
            setPrograms(parsed);
            let cacheSaved = true;
            try {
                await idbSet(EPG_CACHE_KEY, { savedAt: Date.now(), programs: parsed });
            } catch {
                cacheSaved = false;
            }
            setEpgCacheSaved(cacheSaved);
            setEpgMessage(parsed.length.toLocaleString("de-CH") + " Sendungen geladen · " + channelIds.size + " Sender automatisch zugeordnet · " + (cacheSaved ? "im Browsercache gespeichert" : "Cache konnte nicht gespeichert werden") + ". Quelle: epg.today (Mitteleuropa).");
        } catch (cause) {
            setEpgMessage(cause instanceof Error ? cause.message : "Online-EPG konnte nicht geladen werden.");
        } finally {
            setEpgLoading(false);
        }
    }
    function openInVlc(channel: IPTVChannel) {
        const target = new URL(channel.url);
        const intent = `intent://${target.host}${target.pathname}${target.search}#Intent;scheme=${target.protocol.slice(0, -1)};package=org.videolan.vlc;type=video/*;S.browser_fallback_url=${encodeURIComponent(target.toString())};end`;
        window.location.href = intent;
    }

    function playChannel(channel: IPTVChannel) {
        openInVlc(channel);
    }

    function toggleFavorite(id: string) {
        setFavorites((current) => {
            const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
            localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
            return next;
        });
    }

    const nowNext = selected ? getNowNext(selected, programs) : null;

    useEffect(() => {
        const video = videoRef.current;
        if (!selected || !video) return;

        let cancelled = false;
        let hls: { destroy: () => void } | null = null;
        let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
        let networkRecoveries = 0;
        let mediaRecoveries = 0;
        let reportedPlayback = false;
        const onVideoError = () => {
            if (!cancelled) setPlayerMessage("Der Browser hat die Wiedergabe abgebrochen. Stream-Format oder Verbindung prüfen.");
        };
        const onVideoPlaying = () => {
            if (!cancelled) setPlayerMessage("Wiedergabe läuft.");
        };
        const onVideoWaiting = () => {
            if (!cancelled) setPlayerMessage("Stream puffert…");
        };
        video.addEventListener("error", onVideoError);
        video.addEventListener("playing", onVideoPlaying);
        video.addEventListener("waiting", onVideoWaiting);
        setPlayerMessage("Stream wird geladen…");

        void (async () => {
            try {
                const Hls = (await import("hls.js")).default;
                if (cancelled) return;

                if (Hls.isSupported()) {
                    const instance = new Hls({
                        enableWorker: true,
                        lowLatencyMode: false,
                        backBufferLength: 30,
                        manifestLoadingMaxRetry: 4,
                        manifestLoadingRetryDelay: 1000,
                        manifestLoadingMaxRetryTimeout: 8000,
                        levelLoadingMaxRetry: 4,
                        levelLoadingRetryDelay: 1000,
                        fragLoadingMaxRetry: 6,
                        fragLoadingRetryDelay: 1000,
                        fragLoadingMaxRetryTimeout: 10000,
                    });
                    hls = instance;
                    instance.on(Hls.Events.MANIFEST_PARSED, () => {
                        if (!cancelled) setPlayerMessage("Stream geladen. Wiedergabe starten.");
                    });
                    instance.on(Hls.Events.FRAG_BUFFERED, () => {
                        if (!cancelled && !reportedPlayback) {
                            reportedPlayback = true;
                            setPlayerMessage("Videodaten empfangen. Wiedergabe starten.");
                        }
                    });
                    instance.on(Hls.Events.ERROR, (_event, data) => {
                        if (!data.fatal || cancelled) return;
                        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < 3) {
                            networkRecoveries += 1;
                            setPlayerMessage(`Verbindung unterbrochen – neuer Versuch ${networkRecoveries}/3…`);
                            if (recoveryTimer) clearTimeout(recoveryTimer);
                            recoveryTimer = setTimeout(() => {
                                if (!cancelled) instance.startLoad();
                            }, 1200 * networkRecoveries);
                            return;
                        }
                        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
                            mediaRecoveries += 1;
                            setPlayerMessage("Videoformat wird neu initialisiert…");
                            instance.recoverMediaError();
                            return;
                        }
                        setPlayerMessage(
                            data.type === Hls.ErrorTypes.NETWORK_ERROR
                                ? "Stream nicht erreichbar – Netzwerkfehler nach mehreren Versuchen."
                                : data.type === Hls.ErrorTypes.MEDIA_ERROR
                                  ? "Der Browser kann das Videoformat nicht decodieren."
                                  : "Der HLS-Player hat einen nicht behebbaren Fehler festgestellt."
                        );
                    });
                    // Attach the media element before loading the manifest. This avoids
                    // a race on mobile browsers/WebViews where the manifest can load
                    // before the media pipeline is ready to request its segments.
                    instance.on(Hls.Events.MEDIA_ATTACHED, () => {
                        if (!cancelled) instance.loadSource(selected.url);
                    });
                    instance.attachMedia(video);
                    return;
                }

                if (video.canPlayType("application/vnd.apple.mpegurl")) {
                    video.src = selected.url;
                    video.load();
                    setPlayerMessage("Stream geladen. Wiedergabe starten.");
                    return;
                }

                setPlayerMessage("Dieser Browser unterstützt keine HLS-Wiedergabe.");
            } catch {
                if (!cancelled) setPlayerMessage("Der HLS-Player konnte nicht gestartet werden.");
            }
        })();

        return () => {
            cancelled = true;
            video.removeEventListener("error", onVideoError);
            video.removeEventListener("playing", onVideoPlaying);
            video.removeEventListener("waiting", onVideoWaiting);
            if (recoveryTimer) clearTimeout(recoveryTimer);
            if (hls) hls.destroy();
            video.pause();
            video.removeAttribute("src");
            video.load();
        };
    }, [selected]);


    useEffect(() => {
        function handleRemoteKey(event: KeyboardEvent) {
            const target = event.target as HTMLElement | null;
            if (target?.closest("input, textarea, select")) return;
            if (event.key === "Escape") {
                if (document.fullscreenElement) void document.exitFullscreen();
                else if (selected) setSelected(null);
                return;
            }
            const channelKey = event.key === "ChannelUp" || event.key === "ChannelDown";
            const fullscreenArrow =
                Boolean(document.fullscreenElement) && (event.key === "ArrowUp" || event.key === "ArrowDown");
            if (!visible.length || (!channelKey && !fullscreenArrow)) return;
            event.preventDefault();
            const currentIndex = selected ? visible.findIndex((channel) => channel.id === selected.id) : -1;
            const direction = event.key === "ArrowUp" || event.key === "ChannelUp" ? -1 : 1;
            const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + visible.length) % visible.length;
            setSelected(visible[nextIndex]);
        }
        window.addEventListener("keydown", handleRemoteKey);
        return () => window.removeEventListener("keydown", handleRemoteKey);
    }, [visible, selected]);

    return (
        <div className="mx-auto w-full max-w-6xl space-y-4 pb-16">
            <PageHeader icon={Tv} title="IPTV" description="Live-TV aus deiner M3U-Playlist" />
            <p className="text-xs text-muted-foreground">
                Standardmässig wird die lokale Vavoo-/VXParser-Playlist geladen. Die Sender und Provider-Gruppen stammen
                aus deiner VXParser-Datenbank. Eigene autorisierte M3U-Quellen kannst du weiterhin eintragen.
            </p>
            {!channels.length && (
                <section className="rounded-lg border border-border/60 p-4 space-y-3">
                    <h2 className="font-medium">Playlist verbinden</h2>
                    <p className="text-sm text-muted-foreground">
                        Playlist- und EPG-Adressen werden nur lokal in diesem Browser gespeichert.
                    </p>
                    <Input
                        type="url"
                        value={playlistUrl}
                        onChange={(event) => {
                            setPlaylistUrl(event.target.value);
                            saveConfig(event.target.value, epgUrl);
                        }}
                        placeholder="M3U-URL"
                        aria-label="M3U-Playlist-URL"
                    />
                    <Input
                        type="url"
                        value={epgUrl}
                        onChange={(event) => {
                            setEpgUrl(event.target.value);
                            saveConfig(playlistUrl, event.target.value);
                        }}
                        placeholder="XMLTV-EPG-URL (optional)"
                        aria-label="XMLTV-EPG-URL"
                    />
                    <Button onClick={loadPlaylist} disabled={loading || !playlistUrl.trim()} className="w-full">
                        <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />{" "}
                        {loading ? "Lädt…" : "Playlist laden"}
                    </Button>
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                </section>
            )}
            {channels.length > 0 && (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <Button
                            size="sm"
                            variant={filter === "Alle" ? "default" : "outline"}
                            onClick={() => setFilter("Alle")}>
                            Alle Sender
                        </Button>
                        <Button
                            size="sm"
                            variant={filter === "Favoriten" ? "default" : "outline"}
                            onClick={() => setFilter("Favoriten")}>
                            <Heart className="size-4" /> Favoriten
                        </Button>
                        <Button
                            size="sm"
                            variant={showSettings ? "default" : "outline"}
                            onClick={() => setShowSettings((value) => !value)}>
                            <Tv className="size-4" /> Einstellungen
                        </Button>
                        <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                                setChannels([]);
                                setSelected(null);
                            }}>
                            <RefreshCw className="size-4" /> Playlist ändern
                        </Button>
                        <span className="ml-auto text-xs text-muted-foreground">
                            {visible.length} / {channels.length} Sender
                        </span>
                    </div>
                    {showSettings && (
                        <section className="space-y-4 rounded-lg border border-border/60 p-4">
                            <div>
                                <h2 className="text-lg font-semibold">IPTV-Systemeinstellungen</h2>
                                <p className="text-sm text-muted-foreground">
                                    Verwalte Playlist, Wiedergabe und Programmführer an einem Ort.
                                </p>
                            </div>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <div className="space-y-2 rounded-lg border border-border/60 p-3">
                                    <h3 className="font-medium">Allgemein</h3>
                                    <p className="text-sm text-muted-foreground">
                                        Deine IPTV-Konfiguration wird lokal in diesem Browser gespeichert.
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        Geladene Sender: {channels.length.toLocaleString("de-CH")}
                                    </p>
                                </div>
                                <div className="space-y-2 rounded-lg border border-border/60 p-3">
                                    <h3 className="font-medium">Wiedergabe</h3>
                                    <p className="text-sm text-muted-foreground">Standard-Player: VLC</p>
                                    <p className="text-xs text-muted-foreground">
                                        Sender werden direkt in der VLC-App geöffnet.
                                    </p>
                                </div>
                                <div className="space-y-2 rounded-lg border border-border/60 p-3">
                                    <h3 className="font-medium">Playlist</h3>
                                    <Input
                                        type="url"
                                        value={playlistUrl}
                                        onChange={(event) => {
                                            setPlaylistUrl(event.target.value);
                                            saveConfig(event.target.value, epgUrl);
                                        }}
                                        placeholder="M3U-Playlist-URL"
                                        aria-label="M3U-Playlist-URL in den Einstellungen"
                                    />
                                    <Button
                                        size="sm"
                                        className="w-full"
                                        onClick={loadPlaylist}
                                        disabled={loading || !playlistUrl.trim()}>
                                        <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />{" "}
                                        {loading ? "Aktualisiere…" : "Playlist aktualisieren"}
                                    </Button>
                                </div>
                                <div className="space-y-2 rounded-lg border border-border/60 p-3">
                                    <h3 className="font-medium">Programmführer (EPG)</h3>
                                    <Input
                                        type="url"
                                        value={epgUrl}
                                        onChange={(event) => {
                                            setEpgUrl(event.target.value);
                                            saveConfig(playlistUrl, event.target.value);
                                        }}
                                        placeholder="XMLTV-EPG-URL"
                                        aria-label="XMLTV-EPG-URL in den Einstellungen"
                                    />
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        className="w-full"
                                        onClick={loadEpg}
                                        disabled={epgLoading || !epgUrl.trim()}>
                                        <CalendarDays className="size-4" /> {epgLoading ? "Lädt…" : "EPG aktualisieren"}
                                    </Button>
                                    <p className="text-xs text-muted-foreground">
                                        {programs.length.toLocaleString("de-CH")} Programmdaten im Cache
                                    </p>
                                </div>
                                <div className="space-y-2 rounded-lg border border-border/60 p-3 sm:col-span-2">
                                    <h3 className="font-medium">Erweitert / System</h3>
                                    <p className="text-sm text-muted-foreground">
                                        Senderliste und EPG werden zwischengespeichert, damit deine Inhalte beim
                                        nächsten Öffnen schneller bereitstehen.
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        Playlist-Cache: {channels.length ? "geladen" : "nicht geladen"} · EPG-Cache:{" "}
                                        {programs.length ? "geladen" : "leer"}
                                    </p>
                                </div>
                            </div>
                            {error && (
                                <p role="alert" className="text-sm text-destructive">
                                    {error}
                                </p>
                            )}
                            {epgMessage && (
                                <p role="status" className="text-sm text-muted-foreground">
                                    {epgMessage}
                                </p>
                            )}
                        </section>
                    )}
                    <Input
                        type="search"
                        value={channelSearch}
                        onChange={(event) => setChannelSearch(event.target.value)}
                        placeholder="Sender, Gruppe oder TVG-ID suchen…"
                        aria-label="Sender suchen"
                    />
                    <section className="rounded-lg border border-border/60 p-3 space-y-3">
                        <div className="flex flex-col sm:flex-row gap-2">
                            <Input
                                type="url"
                                value={epgUrl}
                                onChange={(event) => {
                                    setEpgUrl(event.target.value);
                                    saveConfig(playlistUrl, event.target.value);
                                }}
                                placeholder="XMLTV-EPG-URL"
                                aria-label="XMLTV-EPG-URL"
                            />
                            <Button
                                onClick={loadEpg}
                                disabled={epgLoading || !epgUrl.trim()}
                                variant="outline"
                                className="shrink-0">
                                <CalendarDays className="size-4" /> {epgLoading ? "Lädt…" : "EPG laden"}
                            </Button>
                            <Button onClick={loadOnlineEpg} disabled={epgLoading} variant="secondary" className="shrink-0">
                                <CalendarDays className="size-4" /> {epgLoading ? "Lädt…" : "Online-EPG suchen"}
                            </Button>
                        </div>
                        {epgMessage && (
                            <p className="text-xs text-muted-foreground" role="status">
                                {epgMessage}
                            </p>
                        )}
                        {programs.length > 0 && (
                            <p className="text-xs text-muted-foreground">
                                EPG {epgCacheSaved ? "im Browsercache" : "nur geladen"} · {programs.length.toLocaleString("de-CH")} Sendungen · Cache: 6 Stunden
                            </p>
                        )}
                    </section>
                    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(280px,360px)] gap-4">
                        <section className="min-w-0 space-y-3">
                            {selected ? (
                                <div className="space-y-3 rounded-lg border border-border/60 p-4">
                                    <div className="flex items-center justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="text-xs text-muted-foreground">Ausgewählter Sender</p>
                                            <h2 className="truncate font-medium">{selected.name}</h2>
                                        </div>
                                        <Button
                                            size="icon"
                                            variant="ghost"
                                            onClick={() => setSelected(null)}
                                            aria-label="Auswahl schließen">
                                            <X className="size-4" />
                                        </Button>
                                    </div>
                                    <div className="overflow-hidden rounded-md bg-black">
                                        <video
                                            ref={videoRef}
                                            className="aspect-video w-full"
                                            controls
                                            playsInline
                                            preload="none"
                                            aria-label={`Live-TV: ${selected.name}`}
                                        />
                                    </div>
                                    <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
                                        {playerMessage}
                                    </p>
                                    <Button className="w-full" variant="outline" onClick={() => openInVlc(selected)}>
                                        <Play className="size-4" /> Alternativ mit VLC öffnen
                                    </Button>
                                    {nowNext?.current && (
                                        <div className="rounded-md bg-muted/40 p-3 text-sm">
                                            <p className="text-xs text-muted-foreground">JETZT</p>
                                            <p className="font-medium">{nowNext.current.title}</p>
                                            {nowNext.current.description && (
                                                <p className="mt-1 text-xs text-muted-foreground">
                                                    {nowNext.current.description}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                    {nowNext?.next && (
                                        <div className="rounded-md border border-border/60 p-3 text-sm">
                                            <p className="text-xs text-muted-foreground">DANACH</p>
                                            <p className="font-medium">{nowNext.next.title}</p>
                                            <p className="text-xs text-muted-foreground">
                                                {new Date(nowNext.next.start).toLocaleTimeString("de-CH", {
                                                    hour: "2-digit",
                                                    minute: "2-digit",
                                                })}
                                            </p>
                                        </div>
                                    )}
                                    {programs.length > 0 && !nowNext?.current && !nowNext?.next && (
                                        <p className="text-xs text-muted-foreground">
                                            Für diesen Sender wurden keine passenden EPG-Daten gefunden. Prüfe die
                                            tvg-id-Zuordnung.
                                        </p>
                                    )}
                                </div>
                            ) : (
                                <div className="flex aspect-video flex-col items-center justify-center gap-2 rounded-lg border border-border/60 bg-muted/20 text-muted-foreground">
                                    <Tv className="size-10" />
                                    <span className="text-sm">Sender auswählen</span>
                                </div>
                            )}
                            <div className="space-y-2">
                                {groupedChannels.map(([groupName, groupChannels], groupIndex) => {
                                    const isExpanded = expandedGroups[groupName] ?? groupIndex === 0;
                                    const nested = new Map<string, IPTVChannel[]>();
                                    for (const channel of groupChannels) {
                                        const rawGroup = (channel.group || "").trim();
                                        const nestedName =
                                            groupName === "Deutschland (DE)"
                                                ? rawGroup.match(/^DE\\s*(?:[|:/ >\\-–—]+)\\s*(.+)$/i)?.[1]?.trim() ||
                                                  rawGroup.match(/^(.+?)\\s*(?:[|:/ >\\-–—]+)\\s*DE$/i)?.[1]?.trim()
                                                : undefined;
                                        const key = nestedName || "";
                                        if (!nested.has(key)) nested.set(key, []);
                                        nested.get(key)!.push(channel);
                                    }
                                    const hasNested = nested.size > 1 || (nested.size === 1 && !nested.has(""));
                                    const renderChannel = (channel: IPTVChannel) => (
                                        <div
                                            key={channel.id}
                                            className="flex min-w-0 items-center gap-2 rounded-md border border-border/60 p-2">
                                            <button
                                                type="button"
                                                onClick={() => playChannel(channel)}
                                                className="flex min-h-11 min-w-0 flex-1 touch-manipulation items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                {channel.logo ? (
                                                    <img
                                                        src={channel.logo}
                                                        alt=""
                                                        className="size-9 shrink-0 object-contain"
                                                        loading="lazy"
                                                    />
                                                ) : (
                                                    <Tv className="size-8 shrink-0 text-muted-foreground" />
                                                )}
                                                <span className="truncate text-sm">{channel.name}</span>
                                            </button>
                                            <Button
                                                size="icon"
                                                variant="ghost"
                                                className="size-8 shrink-0"
                                                onClick={() => toggleFavorite(channel.id)}
                                                aria-label="Favorit umschalten">
                                                <Heart
                                                    className={
                                                        favorites.includes(channel.id)
                                                            ? "size-4 fill-current text-red-500"
                                                            : "size-4"
                                                    }
                                                />
                                            </Button>
                                        </div>
                                    );
                                    return (
                                        <section
                                            key={groupName}
                                            className="overflow-hidden rounded-lg border border-border/60">
                                            <button
                                                type="button"
                                                aria-expanded={isExpanded}
                                                onClick={() =>
                                                    setExpandedGroups((current) => ({
                                                        ...current,
                                                        [groupName]: !isExpanded,
                                                    }))
                                                }
                                                className="flex min-h-12 w-full touch-manipulation items-center justify-between gap-3 bg-muted/30 px-3 py-2 text-left font-medium hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                <span className="truncate">{groupName}</span>
                                                <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                                                    {groupChannels.length} Sender{" "}
                                                    <span aria-hidden="true">{isExpanded ? "−" : "+"}</span>
                                                </span>
                                            </button>
                                            {isExpanded && (
                                                <div className="space-y-2 p-2">
                                                    {hasNested ? (
                                                        Array.from(nested.entries()).map(([subName, items]) => (
                                                            <div
                                                                key={subName || "other"}
                                                                className="overflow-hidden rounded-md border border-border/60">
                                                                <div className="bg-muted/20 px-3 py-2 text-sm font-medium">
                                                                    {subName || "Weitere DE-Sender"}{" "}
                                                                    <span className="text-xs font-normal text-muted-foreground">
                                                                        · {items.length}
                                                                    </span>
                                                                </div>
                                                                <div className="grid grid-cols-1 gap-1 p-2 sm:grid-cols-2">
                                                                    {items.map(renderChannel)}
                                                                </div>
                                                            </div>
                                                        ))
                                                    ) : (
                                                        <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                                                            {groupChannels.map(renderChannel)}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </section>
                                    );
                                })}
                            </div>
                            {!visible.length && (
                                <p className="py-6 text-center text-sm text-muted-foreground">
                                    Keine Sender in dieser Auswahl.
                                </p>
                            )}
                        </section>
                        <aside className="hidden space-y-2 rounded-lg border border-border/60 p-3 lg:block">
                            <h2 className="text-sm font-medium">Senderliste</h2>
                            <div className="max-h-[65vh] space-y-1 overflow-y-auto">
                                {visible.map((channel, index) => (
                                    <button
                                        key={channel.id}
                                        type="button"
                                        onClick={() => playChannel(channel)}
                                        className={
                                            "relative z-10 flex min-h-11 w-full touch-manipulation items-center gap-2 rounded-md p-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring " +
                                            (selected?.id === channel.id ? "bg-accent" : "hover:bg-muted/60")
                                        }>
                                        <span className="w-6 text-right text-xs text-muted-foreground">
                                            {index + 1}
                                        </span>
                                        <span className="flex-1 truncate">{channel.name}</span>
                                        <Play className="size-3 shrink-0" />
                                    </button>
                                ))}
                            </div>
                        </aside>
                    </div>
                    {error && (
                        <p role="alert" className="text-sm text-destructive">
                            {error}
                        </p>
                    )}
                </>
            )}
            {!channels.length && (
                <p className="text-xs text-muted-foreground">
                    Senderliste wird geladen. Playlist- und EPG-Einstellungen bleiben lokal in diesem Browser
                    gespeichert.
                </p>
            )}
        </div>
    );
}