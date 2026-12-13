"use client";

import { get as idbGet, set as idbSet } from "idb-keyval";
import { CalendarDays, Download, Heart, Play, RefreshCw, Tv, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type IPTVChannel, parseM3U } from "@/lib/iptv/m3u";
import { exportBundleM3U } from "@/lib/iptv/bundle-export";
import { parseXMLTV, type XMLTVProgram } from "@/lib/iptv/xmltv";

const STORAGE_KEY = "debridui-iptv-config";
const FAVORITES_KEY = "debridui-iptv-favorites";
const EPG_CACHE_KEY = "debridui-iptv-epg";
const PLAYLIST_CACHE_KEY = "debridui-iptv-playlist";
const EPG_CACHE_TTL = 6 * 60 * 60 * 1000;

type IPTVConfig = { playlistUrl?: string; epgUrl?: string };

async function fetchIPTVText(url: string): Promise<string> {
    const isInternalVxParser = url === "/api/iptv/vxparser/playlist";
    const attempts = isInternalVxParser ? 36 : 1;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
        let response: Response;
        try {
            const requestUrl = url.startsWith("/") ? url : `/api/iptv/proxy?url=${encodeURIComponent(url)}`;
            response = await fetch(requestUrl, { method: "GET", cache: "no-store" });
        } catch (cause) {
            if (!isInternalVxParser || attempt === attempts - 1) throw cause;
            lastError = cause instanceof Error ? cause : new Error("VXParser ist noch nicht erreichbar.");
            await new Promise((resolve) => setTimeout(resolve, 10000));
            continue;
        }

        if (!response.ok) {
            let message = `IPTV-Abruf fehlgeschlagen (HTTP ${response.status}).`;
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
            const retryDelayMs =
                Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                    ? Math.min(retryAfterSeconds, 30) * 1000
                    : 5000;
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

const CHANNEL_LANGUAGE_LABELS = [
    // Kosovo is a useful regional hint; North Macedonia requires explicit Albanian language metadata.
    { name: "Albanisch", terms: ["alban", "shqip", "albania", "kosovo", "kosova"], codes: ["AL", "ALB", "XK", "XKX"] },
    { name: "German", terms: ["german", "deutsch", "germany", "deu", "deutschland"], codes: ["DE", "DEU"] },
    { name: "Schweiz", terms: ["schweiz", "swiss", "suisse", "svizzera", "switzerland"], codes: ["CH", "CHE"] },
    { name: "Türkisch", terms: ["turk", "türk", "turkiye", "türkiye"], codes: [] },
] as const;

function classifyChannelLanguage(channel: IPTVChannel): string | null {
    const groupValue = (channel.group || "").trim().toLocaleUpperCase("de");
    const groupCode = groupValue.match(/(?:^|[^A-Z0-9])(ALB?|DEU?|CH)(?=$|[^A-Z0-9])/)?.[1];
    const languageValue = (channel.language || "").trim().toLocaleLowerCase("de");
    const explicitAlbanianLanguage = /alban|shqip/.test(languageValue);
    const searchable = [channel.group, channel.name, channel.tvgId || "", channel.countryCode || "", languageValue]
        .join(" ")
        .toLocaleLowerCase("de");
    // MK alone is not a language signal: only explicit Albanian/ Shqip metadata qualifies.
    if (explicitAlbanianLanguage) return "Albanisch";
    const countryCode = (channel.countryCode || "").trim().toUpperCase();
    const explicitCode = CHANNEL_LANGUAGE_LABELS.find((label) => label.codes.includes(countryCode as never));
    if (explicitCode) return explicitCode.name;
    const groupMatch = groupCode
        ? CHANNEL_LANGUAGE_LABELS.find((label) => label.codes.includes(groupCode as never))
        : undefined;
    if (groupMatch) return groupMatch.name;
    const hasCountryCode = (code: string) =>
        new RegExp(`(^|[^a-z0-9])${code.toLowerCase()}([^a-z0-9]|$)`).test(searchable);
    return (
        CHANNEL_LANGUAGE_LABELS.find(
            (label) => label.terms.some((term) => searchable.includes(term)) || label.codes.some(hasCountryCode)
        )?.name ?? null
    );
}

function requestedChannelLanguage(query: string): string | null {
    const normalized = query.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (/alban|shqip|kosovo|kosova/.test(normalized)) return "Albanisch";
    if (/german|deutsch|germany|deu/.test(normalized)) return "German";
    if (/schweiz|swiss|suisse|svizzera|switzerland/.test(normalized)) return "Schweiz";
    if (/turk|turkiye/.test(normalized)) return "Türkisch";
    return null;
}

export default function IPTVPage() {
    const [playlistUrl, setPlaylistUrl] = useState("");
    const [epgUrl, setEpgUrl] = useState("");
    const [xtreamServer, setXtreamServer] = useState("");
    const [xtreamUsername, setXtreamUsername] = useState("");
    const [xtreamPassword, setXtreamPassword] = useState("");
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

    useEffect(() => {
        try {
            const config = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVConfig;
            const legacyPlaylist = config.playlistUrl === "/api/iptv/playlist" || config.playlistUrl === "/api/iptv/vxparser/playlist";
            // Start with no source configured. The authorized-playlist endpoint is an optional
            // server-side source and must not be auto-requested when the user intends to connect Xtream.
            const initialPlaylist = !config.playlistUrl || legacyPlaylist ? "" : config.playlistUrl;
            setPlaylistUrl(initialPlaylist);
            setEpgUrl(config.epgUrl || "");
            autoLoadUrlRef.current = initialPlaylist;
            if (legacyPlaylist || !config.playlistUrl) {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...config, playlistUrl: "" }));
            }
            const localCache = JSON.parse(localStorage.getItem(PLAYLIST_CACHE_KEY) || "null") as {
                url?: string;
                channels?: IPTVChannel[];
            } | null;
            if (
                initialPlaylist !== "/api/iptv/authorized-playlist" &&
                !legacyPlaylist &&
                localCache?.url === initialPlaylist &&
                Array.isArray(localCache?.channels) &&
                localCache.channels.length
            ) {
                setChannels(localCache.channels);
            }
            setFavorites(JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]"));
            // EPG data can exceed localStorage quotas; persist the guide in IndexedDB.
            try {
                localStorage.removeItem(EPG_CACHE_KEY);
            } catch {
                /* Ignore unavailable storage. */
            }
            void idbGet<{ savedAt?: number; programs?: XMLTVProgram[] }>(EPG_CACHE_KEY)
                .then((cached) => {
                    if (
                        cached?.savedAt &&
                        Date.now() - cached.savedAt < EPG_CACHE_TTL &&
                        Array.isArray(cached.programs)
                    ) {
                        setPrograms(cached.programs);
                        setEpgCacheSaved(true);
                    }
                })
                .catch(() => {
                    /* EPG can be loaded again if IndexedDB is unavailable. */
                });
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
                // VXParser proxy-capability URLs remain valid for one year. Reuse the parsed list on page visits.
                if (cached?.url === savedUrl && Array.isArray(cached.channels) && cached.channels.length) {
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
                if (embeddedEpg && !currentConfig.epgUrl) setEpgUrl(embeddedEpg);
                localStorage.setItem(
                    STORAGE_KEY,
                    JSON.stringify({
                        ...currentConfig,
                        playlistUrl: savedUrl,
                        epgUrl: currentConfig.epgUrl || embeddedEpg || "",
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
        const language = requestedChannelLanguage(query);
        return channels.filter((channel) => {
            const matchesFavorite = filter !== "Favoriten" || favorites.includes(channel.id);
            if (!matchesFavorite) return false;
            // Language/country searches select the classified channel group instead of
            // accidentally matching unrelated provider text or channel identifiers.
            if (language) return classifyChannelLanguage(channel) === language;
            const searchable = [channel.name, channel.group || "", channel.tvgId || ""]
                .join(" ")
                .toLocaleLowerCase("de");
            return !query || searchable.includes(query);
        });
    }, [channels, filter, favorites, channelSearch]);
    const groupedChannels = useMemo(() => {
        // Preserve the provider's original group titles, channel order and inter-group order.
        // The language filter/search only selects a subset; it never renames or re-sorts groups.
        const groups = new Map<string, IPTVChannel[]>();
        for (const channel of visible) {
            const providerGroup = (channel.group || "").trim() || "Weitere Sender";
            if (!groups.has(providerGroup)) groups.set(providerGroup, []);
            groups.get(providerGroup)!.push(channel);
        }
        return Array.from(groups.entries());
    }, [visible]);

    function saveConfig(nextPlaylist = playlistUrl, nextEpg = epgUrl) {
        const current = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVConfig;
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, playlistUrl: nextPlaylist, epgUrl: nextEpg }));
    }

    async function loadPlaylist(sourceUrl = playlistUrl, persist = true) {
        const requestedUrl = sourceUrl.trim();
        if (
            !/^https?:\/\//i.test(requestedUrl) &&
            requestedUrl !== "/api/iptv/playlist" &&
            requestedUrl !== "/api/iptv/authorized-playlist"
        ) {
            setError("Bitte eine gültige M3U-URL eingeben.");
            return;
        }
        setLoading(true);
        setError("");
        setSelected(null);
        try {
            const source = await fetchIPTVText(requestedUrl);
            const parsed = parseM3U(source);
            if (!parsed.length) throw new Error("Keine Sender gefunden. Bitte M3U-Format und URL prüfen.");
            setChannels(parsed);
            if (persist) {
                void idbSet(PLAYLIST_CACHE_KEY, { url: requestedUrl, channels: parsed });
                try {
                    localStorage.setItem(PLAYLIST_CACHE_KEY, JSON.stringify({ url: requestedUrl, channels: parsed }));
                } catch {
                    /* IndexedDB remains the durable cache. */
                }
            }
            const embeddedEpg = source.match(/(?:url-tvg|x-tvg-url)="([^"]+)"/i)?.[1];
            if (embeddedEpg && !epgUrl) setEpgUrl(embeddedEpg);
            if (persist) saveConfig(requestedUrl, epgUrl || embeddedEpg || "");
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

    async function loadXtream() {
        try {
            const rawServer = xtreamServer.trim();
            if (!rawServer || !xtreamUsername.trim() || !xtreamPassword) {
                setError("Bitte Serveradresse, Benutzername und Passwort eingeben.");
                return;
            }
            const server = new URL(rawServer.includes("://") ? rawServer : "https://" + rawServer);
            if (!["http:", "https:"].includes(server.protocol) || server.username || server.password) {
                throw new Error("Bitte eine gültige öffentliche HTTP- oder HTTPS-Serveradresse ohne Zugangsdaten eingeben.");
            }
            server.search = "";
            server.hash = "";
            if (/\/(?:get|player_api)\.php$/i.test(server.pathname)) {
                server.pathname = server.pathname.replace(/(?:get|player_api)\.php$/i, "get.php");
            } else {
                server.pathname = server.pathname.replace(/\/+$/, "") + "/get.php";
            }
            server.searchParams.set("username", xtreamUsername.trim());
            server.searchParams.set("password", xtreamPassword);
            server.searchParams.set("type", "m3u_plus");
            server.searchParams.set("output", "m3u8");
            const epg = new URL(server.toString());
            epg.pathname = epg.pathname.replace(/get\.php$/i, "xmltv.php");
            epg.searchParams.delete("type");
            epg.searchParams.delete("output");
            setPlaylistUrl("");
            setEpgUrl(epg.toString());
            // Credentials stay in component memory; do not persist credential-bearing URLs.
            await loadPlaylist(server.toString(), false);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Xtream-Verbindung konnte nicht vorbereitet werden.");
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
            setEpgMessage(
                cacheSaved
                    ? `${parsed.length.toLocaleString("de-CH")} Sendungen geladen und im Browsercache gespeichert.`
                    : `${parsed.length.toLocaleString("de-CH")} Sendungen geladen, aber der Browsercache konnte nicht gespeichert werden.`
            );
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
            if (document.querySelector("parsererror")) {
                throw new Error("Die Online-EPG-Datei ist ungültig.");
            }
            const normalizeName = (value: string) =>
                value
                    .toLocaleLowerCase("de")
                    .normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "")
                    .replace(/[^a-z0-9]+/g, "");
            const channelIds = new Map<string, string>();
            for (const guideChannel of Array.from(document.querySelectorAll("channel"))) {
                const guideId = guideChannel.getAttribute("id");
                if (!guideId) continue;
                const guideNames = Array.from(guideChannel.querySelectorAll("display-name"))
                    .map((node) => normalizeName(node.textContent || ""))
                    .filter(Boolean);
                const match = channels.find((channel) =>
                    [channel.name, channel.tvgId || ""]
                        .map(normalizeName)
                        .filter(Boolean)
                        .some((name) => guideNames.includes(name))
                );
                if (match) channelIds.set(guideId, match.tvgId || match.id);
            }
            const parsed = parseXMLTV(source).map((program) => ({
                ...program,
                channelId: channelIds.get(program.channelId) || program.channelId,
            }));
            if (!parsed.length) {
                throw new Error("Die Online-EPG-Datei enthält keine Programmdaten.");
            }
            setPrograms(parsed);
            let cacheSaved = true;
            try {
                await idbSet(EPG_CACHE_KEY, { savedAt: Date.now(), programs: parsed });
            } catch {
                cacheSaved = false;
            }
            setEpgCacheSaved(cacheSaved);
            setEpgMessage(
                `${parsed.length.toLocaleString("de-CH")} Sendungen geladen · ${channelIds.size} Sender automatisch zugeordnet · ${cacheSaved ? "im Browsercache gespeichert" : "Cache konnte nicht gespeichert werden"}. Quelle: epg.today (Mitteleuropa).`
            );
        } catch (cause) {
            setEpgMessage(cause instanceof Error ? cause.message : "Online-EPG konnte nicht geladen werden.");
        } finally {
            setEpgLoading(false);
        }
    }

    function openInVlc(channel: IPTVChannel) {
        const target = new URL(channel.url);
        // Let VLC detect the actual HLS MIME type from the response. Forcing
        // video/* here can make Android launch VLC and immediately close it.
        const intent = `intent://${target.host}${target.pathname}${target.search}#Intent;scheme=${target.protocol.slice(0, -1)};package=org.videolan.vlc;S.browser_fallback_url=${encodeURIComponent(target.toString())};end`;
        window.location.href = intent;
    }

    function playChannel(channel: IPTVChannel) {
        setSelected(channel);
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
            <PageHeader icon={Tv} title="IPTV" description="Live-TV und Senderlisten" />
            <section className="rounded-lg border border-primary/30 bg-primary/5 p-4 space-y-2">
                <div className="font-medium">Kein Xtream-Benutzername oder Passwort?</div>
                <p className="text-sm text-muted-foreground">
                    Dann öffne WATCHED. Dort werden verfügbare Add-ons gesucht – du brauchst dafür keine Xtream-Zugangsdaten.
                </p>
                <Button asChild className="w-full">
                    <a href="/iptv/watched">WATCHED öffnen</a>
                </Button>
            </section>
            <p className="text-xs text-muted-foreground">
                M3U und Xtream sind zusätzliche Importmöglichkeiten, wenn du bereits eine eigene Playlist oder Anbieter-Zugangsdaten hast.
            </p>
            {(!channels.length || showSettings) && (
                <section className="rounded-lg border border-border/60 p-4 space-y-3">
                    <h2 className="font-medium">Andere Quelle verbinden (optional)</h2>
                    <p className="text-sm text-muted-foreground">
                        Nur verwenden, wenn du bereits eine eigene M3U-Playlist oder Xtream-Zugangsdaten hast. Playlist- und EPG-Adressen werden lokal in diesem Browser gespeichert.
                    </p>
                    <div className="space-y-2 rounded-md border border-border/60 p-3">
                        <h3 className="text-sm font-medium">Xtream-Login</h3>
                        <Input
                            type="url"
                            value={xtreamServer}
                            onChange={(event) => setXtreamServer(event.target.value)}
                            placeholder="Serveradresse, z. B. https://anbieter.example:port"
                            aria-label="Xtream-Serveradresse"
                        />
                        <Input
                            value={xtreamUsername}
                            onChange={(event) => setXtreamUsername(event.target.value)}
                            placeholder="Benutzername"
                            aria-label="Xtream-Benutzername"
                            autoComplete="username"
                        />
                        <Input
                            type="password"
                            value={xtreamPassword}
                            onChange={(event) => setXtreamPassword(event.target.value)}
                            placeholder="Passwort"
                            aria-label="Xtream-Passwort"
                            autoComplete="current-password"
                        />
                        <Button onClick={loadXtream} disabled={loading || !xtreamServer.trim() || !xtreamUsername.trim() || !xtreamPassword} className="w-full">
                            <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />{" "}
                            {loading ? "Verbindet…" : "Mit Xtream verbinden"}
                        </Button>
                    </div>
                    <div className="text-center text-xs text-muted-foreground">oder M3U-URL verwenden</div>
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
                    <Button onClick={() => void loadPlaylist()} disabled={loading || !playlistUrl.trim()} className="w-full">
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
                                const content = exportBundleM3U(visible, { epgUrl });
                                const blob = new Blob([content], { type: "audio/x-mpegurl;charset=utf-8" });
                                const url = URL.createObjectURL(blob);
                                const anchor = document.createElement("a");
                                anchor.href = url;
                                anchor.download = "debridui-playlist.m3u";
                                document.body.appendChild(anchor);
                                anchor.click();
                                anchor.remove();
                                URL.revokeObjectURL(url);
                            }}
                            disabled={!visible.length}>
                            <Download className="size-4" /> M3U exportieren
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
                                        onClick={() => void loadPlaylist()}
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
                    <section className="rounded-lg border border-border/60 p-3 space-y-2">
                        <h2 className="text-sm font-medium">Wiedergabe mit VLC</h2>
                        <p className="text-sm text-muted-foreground">
                            Der integrierte Browser-Player ist entfernt. Tippe einen Sender an, um ihn direkt in VLC zu
                            öffnen.
                        </p>
                    </section>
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
                            <Button
                                onClick={loadOnlineEpg}
                                disabled={epgLoading || !channels.length}
                                variant="secondary"
                                className="shrink-0">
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
                                EPG {epgCacheSaved ? "im Browsercache" : "nur geladen"}{" "}
                                {programs.length.toLocaleString("de-CH")} Sendungen · Cache: 6 Stunden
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
                                    <Button className="w-full" onClick={() => openInVlc(selected)}>
                                        <Play className="size-4" /> Erneut mit VLC öffnen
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
                    Sender werden direkt mit VLC geöffnet. Playlist- und EPG-Adressen bleiben lokal in diesem Browser
                    gespeichert.
                </p>
            )}
        </div>
    );
}
