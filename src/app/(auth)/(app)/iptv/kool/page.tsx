"use client";

import { useEffect, useMemo, useState } from "react";
import { Download, ExternalLink, Play, RefreshCw, Tv } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseM3U, type IPTVChannel } from "@/lib/iptv/m3u";
import { exportBundleM3U } from "@/lib/iptv/bundle-export";

export default function KoolIPTVPage() {
    const [playlistUrl, setPlaylistUrl] = useState("");
    const [channels, setChannels] = useState<IPTVChannel[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [source, setSource] = useState<"vxparser" | "upload" | "url" | null>(null);
    const [selectedGroup, setSelectedGroup] = useState("Alle Kategorien");
    const [visibleCount, setVisibleCount] = useState(200);
    const [externalPlaylistUrl, setExternalPlaylistUrl] = useState("");
    const [shareLoading, setShareLoading] = useState(false);
    const [shareError, setShareError] = useState("");
    const categories = useMemo(() => {
        const counts = new Map<string, number>();
        for (const channel of channels) {
            const group = channel.group?.trim() || "Weitere Sender";
            counts.set(group, (counts.get(group) || 0) + 1);
        }
        return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], "de"));
    }, [channels]);
    const filteredChannels = useMemo(
        () => selectedGroup === "Alle Kategorien" ? channels : channels.filter((channel) => (channel.group?.trim() || "Weitere Sender") === selectedGroup),
        [channels, selectedGroup]
    );
    const exportableCount = channels.filter((channel) => {
        try {
            const url = new URL(channel.url);
            return url.protocol === "http:" || url.protocol === "https:";
        } catch { return false; }
    }).length;

    async function loadPlaylistFile(file?: File) {
        if (!file) return;
        setError("");
        if (file.size > 25 * 1024 * 1024) { setError("Die Playlist ist größer als 25 MB."); return; }
        try {
            const parsed = parseM3U(await file.text());
            if (!parsed.length) throw new Error("In der Datei wurden keine gültigen HTTP(S)-Sender gefunden.");
            setChannels(parsed);
            setSource("upload");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "M3U-Datei konnte nicht gelesen werden.");
        }
    }

    async function loadKoolPlaylist() {
        const url = playlistUrl.trim();
        if (!/^https:\/\//i.test(url)) {
            setError("Bitte die HTTPS-M3U-Adresse aus deinem autorisierten Kool-Zugang eingeben.");
            return;
        }
        setLoading(true);
        setError("");
        try {
            const response = await fetch("/api/iptv/proxy?url=" + encodeURIComponent(url), { cache: "no-store" });
            if (!response.ok) {
                const data = await response.json().catch(() => ({})) as { error?: string };
                throw new Error(data.error || "Kool-Playlist konnte nicht geladen werden (HTTP " + response.status + ").");
            }
            const text = await response.text();
            const parsed = parseM3U(text);
            if (!parsed.length) throw new Error("Die Adresse lieferte keine abspielbaren M3U-Sender. Eine Portal-Webseite ist keine M3U-Playlist.");
            setChannels(parsed);
            setSource("url");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Playlist konnte nicht geladen werden.");
        } finally {
            setLoading(false);
        }
    }

    async function loadFromVxParser() {
        setLoading(true);
        setError("");
        try {
            const response = await fetch("/api/iptv/vxparser/playlist", { cache: "no-store" });
            if (!response.ok) {
                const data = await response.json().catch(() => ({})) as { error?: string };
                throw new Error(data.error || "Der konfigurierte VXParser-Katalog ist derzeit nicht erreichbar.");
            }
            const playlist = await response.text();
            const parsed = parseM3U(playlist);
            if (!parsed.length) throw new Error("VXParser hat keine gültigen Live-TV-Sender geliefert.");
            setChannels(parsed);
            setSource("vxparser");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "VXParser-Katalog konnte nicht geladen werden.");
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        void loadFromVxParser();
        // Load the configured VXParser catalog when this page opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    function openInVlc(event: React.MouseEvent<HTMLAnchorElement>, streamUrl: string) {
        // Android browsers can hand an ACTION_VIEW intent to the installed VLC app.
        if (/Android/i.test(navigator.userAgent)) {
            event.preventDefault();
            try {
                const stream = new URL(streamUrl);
                const fallback = encodeURIComponent(streamUrl);
                const intent = `intent://${stream.host}${stream.pathname}${stream.search}#Intent;scheme=${stream.protocol.slice(0, -1)};package=org.videolan.vlc;type=application/vnd.apple.mpegurl;S.browser_fallback_url=${fallback};end`;
                window.location.href = intent;
            } catch {
                window.location.href = streamUrl;
            }
        }
    }

    async function createExternalPlaylistLink() {
        setShareLoading(true);
        setShareError("");
        try {
            const response = await fetch("/api/iptv/vxparser/share-link", { cache: "no-store" });
            const data = await response.json() as { playlistUrl?: string; error?: string; expiresAt?: string };
            if (!response.ok || !data.playlistUrl) throw new Error(data.error || "Playlist-Link konnte nicht erstellt werden.");
            setExternalPlaylistUrl(data.playlistUrl);
        } catch (cause) {
            setShareError(cause instanceof Error ? cause.message : "Playlist-Link konnte nicht erstellt werden.");
        } finally {
            setShareLoading(false);
        }
    }

    function exportPlaylist() {
        const content = exportBundleM3U(channels);
        const blob = new Blob([content], { type: "audio/x-mpegurl;charset=utf-8" });
        const href = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.download = "kool-to.m3u";
        anchor.click();
        URL.revokeObjectURL(href);
    }

    return (
        <div className="mx-auto w-full max-w-6xl space-y-4 pb-16">
            <PageHeader icon={Tv} title="Kool.to IPTV" description="Kool-/Live-TV-Sender über den verbundenen VXParser automatisch laden und als M3U exportieren" />
            <section className="space-y-3 rounded-lg border border-border/60 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h2 className="font-medium">Kool.to-Playlist verbinden</h2>
                        <p className="mt-1 text-sm text-muted-foreground">
                            Füge hier die M3U-Adresse ein, die Kool bzw. dein autorisierter Anbieter für deinen Zugang bereitstellt.
                        </p>
                    </div>
                    <a href="https://kool.to/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm underline">
                        Kool.to öffnen <ExternalLink className="size-3" />
                    </a>
                </div>
                <Button onClick={() => void loadFromVxParser()} disabled={loading} variant="default" className="w-full">
                    <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />
                    {loading ? "VXParser-Katalog wird geladen…" : "Sender automatisch über VXParser laden"}
                </Button>
                {source === "vxparser" && <p className="text-sm text-muted-foreground">Senderliste direkt aus dem in DebridUI konfigurierten VXParser geladen.</p>}
                <label className="block space-y-2 text-sm">
                    <span className="font-medium">Oder vorhandene Kool-M3U-Datei importieren</span>
                    <input type="file" accept=".m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl" onChange={(event) => void loadPlaylistFile(event.target.files?.[0])} className="block w-full text-sm file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-2" />
                </label>
                <Input type="url" value={playlistUrl} onChange={(event) => setPlaylistUrl(event.target.value)} placeholder="https://… (deine autorisierte M3U-Adresse)" aria-label="Kool.to M3U-Adresse" />
                <Button onClick={() => void loadKoolPlaylist()} disabled={loading || !playlistUrl.trim()} className="w-full">
                    <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />
                    {loading ? "Lädt Kool-Playlist…" : "Kool-Playlist laden"}
                </Button>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </section>
            {channels.length > 0 && (
                <section className="space-y-3 rounded-lg border border-border/60 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h2 className="font-medium">{channels.length.toLocaleString("de-CH")} Sender geladen</h2>
                            <p className="text-sm text-muted-foreground">{categories.length} Kategorien · {exportableCount.toLocaleString("de-CH")} exportierbare Sender</p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <Button onClick={exportPlaylist}><Download className="size-4" /> {exportableCount.toLocaleString("de-CH")} Sender exportieren</Button>
                            <Button variant="outline" onClick={() => void createExternalPlaylistLink()} disabled={shareLoading}>
                                {shareLoading ? "Link wird erstellt…" : "M3U-Link für Tuvora erstellen"}
                            </Button>
                        </div>
                    </div>
                    {shareError && <p role="alert" className="text-sm text-destructive">{shareError}</p>}
                    {externalPlaylistUrl && (
                        <div className="space-y-2 rounded-md border border-border p-3">
                            <p className="text-sm font-medium">Dein persönlicher M3U-Link (gültig 1 Jahr)</p>
                            <Input readOnly value={externalPlaylistUrl} onFocus={(event) => event.currentTarget.select()} aria-label="Persönlicher M3U-Link" />
                            <Button variant="outline" className="w-full" onClick={() => void navigator.clipboard.writeText(externalPlaylistUrl)}>Link kopieren</Button>
                            <p className="text-xs text-muted-foreground">Wer diesen Link besitzt, kann deine Live-TV-Playlist verwenden. Er enthält nur Live-TV, keine Filme oder Serien. Bewahre ihn privat auf.</p>
                        </div>
                    )}
                    <div className="flex flex-wrap items-center gap-3">
                        <label className="text-sm font-medium" htmlFor="kool-category">Kategorie</label>
                        <select id="kool-category" value={selectedGroup} onChange={(event) => { setSelectedGroup(event.target.value); setVisibleCount(200); }} className="min-w-56 rounded-md border border-border bg-background px-3 py-2 text-sm">
                            <option value="Alle Kategorien">Alle Kategorien ({channels.length.toLocaleString("de-CH")})</option>
                            {categories.map(([group, count]) => <option key={group} value={group}>{group} ({count.toLocaleString("de-CH")})</option>)}
                        </select>
                    </div>
                    <p className="text-xs text-muted-foreground">Unter Android wird VLC per App-Intent gestartet. Falls VLC nicht installiert ist oder Android den Start blockiert, bleibt die Stream-Adresse als Fallback verfügbar.</p>
                    <div className="max-h-[32rem] space-y-1 overflow-auto">
                        {filteredChannels.slice(0, visibleCount).map((channel) => (
                            <div key={channel.id} className="flex items-center justify-between gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted/50">
                                <div className="min-w-0">
                                    <p className="truncate font-medium">{channel.name}</p>
                                    <p className="truncate text-xs text-muted-foreground">{channel.group}</p>
                                </div>
                                <a
                                    href={channel.url}
                                    onClick={(event) => openInVlc(event, channel.url)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={`Stream mit VLC öffnen: ${channel.name}`}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-3 py-2 text-xs font-medium hover:bg-accent"
                                >
                                    <Play className="size-3.5" />
                                    In VLC öffnen
                                </a>
                            </div>
                        ))}
                        {filteredChannels.length > visibleCount && <Button variant="outline" className="w-full" onClick={() => setVisibleCount((count) => count + 200)}>Weitere {Math.min(200, filteredChannels.length - visibleCount)} Sender anzeigen ({filteredChannels.length - visibleCount} verbleibend)</Button>}
                        <p className="px-2 text-xs text-muted-foreground">{filteredChannels.length.toLocaleString("de-CH")} Sender in dieser Auswahl. Der Export enthält immer alle {exportableCount.toLocaleString("de-CH")} gültigen Sender aus sämtlichen Kategorien.</p>
                    </div>
                </section>
            )}
            <p className="text-xs text-muted-foreground">
                Hinweis: Der automatische Import nutzt den bereits in DebridUI verbundenen VXParser und dessen konfigurierten Senderkatalog. Die direkte Kool-Katalogauflösung muss dort für deinen autorisierten Zugang eingerichtet sein. Alternativ kannst du weiterhin eine autorisierte M3U-Adresse oder Datei importieren.
            </p>
        </div>
    );
}
