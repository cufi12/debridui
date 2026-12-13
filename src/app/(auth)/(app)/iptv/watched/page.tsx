"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownToLine, RefreshCw, Tv, Globe2 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseM3U } from "@/lib/iptv/m3u";
import { exportBundleM3U } from "@/lib/iptv/bundle-export";

type WatchedAddon = {
    id?: string;
    name?: string;
    description?: string;
    version?: string;
    type?: string;
};
type IptvAddon = WatchedAddon & {
    playlistUrl: string | null;
    supportsIptvAction: boolean;
};

const PUBLIC_PLAYLISTS = {
    ch: { label: "Schweiz", url: "https://iptv-org.github.io/iptv/countries/ch.m3u", filename: "iptv-schweiz.m3u" },
    de: { label: "Deutschland", url: "https://iptv-org.github.io/iptv/countries/de.m3u", filename: "iptv-deutschland.m3u" },
    at: { label: "Österreich", url: "https://iptv-org.github.io/iptv/countries/at.m3u", filename: "iptv-oesterreich.m3u" },
    all: { label: "Weltweit", url: "https://iptv-org.github.io/iptv/index.m3u", filename: "iptv-weltweit.m3u" },
} as const;

type PublicRegion = keyof typeof PUBLIC_PLAYLISTS;

function downloadText(filename: string, content: string) {
    const blob = new Blob([content], { type: "audio/x-mpegurl;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(objectUrl);
}

export default function WatchedIPTVPage() {
    const router = useRouter();
    const [repositoryUrl, setRepositoryUrl] = useState("https://addons.watched.com");
    const [addons, setAddons] = useState<WatchedAddon[]>([]);
    const [iptv, setIptv] = useState<IptvAddon[]>([]);
    const [loading, setLoading] = useState(false);
    const [publicLoading, setPublicLoading] = useState(false);
    const [publicRegion, setPublicRegion] = useState<PublicRegion>("ch");
    const [publicCount, setPublicCount] = useState<number | null>(null);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");

    async function discover() {
        setLoading(true);
        setError("");
        setMessage("");
        setAddons([]);
        setIptv([]);
        try {
            const response = await fetch("/api/iptv/watched?url=" + encodeURIComponent(repositoryUrl), { cache: "no-store" });
            const result = await response.json() as {
                error?: string;
                addons?: WatchedAddon[];
                iptv?: IptvAddon[];
                discovered?: number;
            };
            if (!response.ok) throw new Error(result.error || "WATCHED-Repository konnte nicht geladen werden.");
            setAddons(result.addons || []);
            setIptv(result.iptv || []);
            setMessage((result.discovered || 0) + " Add-ons erkannt · " + (result.iptv || []).length + " IPTV-Add-ons gefunden.");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Unbekannter Fehler.");
        } finally {
            setLoading(false);
        }
    }

    async function loadPublicPlaylist() {
        const source = PUBLIC_PLAYLISTS[publicRegion];
        setPublicLoading(true);
        setError("");
        setMessage("");
        setPublicCount(null);
        try {
            const response = await fetch("/api/iptv/proxy?url=" + encodeURIComponent(source.url), { cache: "no-store" });
            if (!response.ok) {
                const result = await response.json().catch(() => ({})) as { error?: string };
                throw new Error(result.error || "Öffentliche Senderliste konnte nicht geladen werden.");
            }
            const playlist = await response.text();
            const channels = parseM3U(playlist);
            if (!channels.length) throw new Error("Die Senderliste enthält aktuell keine abspielbaren Einträge.");
            const epgUrl = playlist.match(/(?:x-tvg-url|url-tvg)="(https:\/\/[^"]+)"/i)?.[1];
            const generated = exportBundleM3U(channels, { epgUrl });
            downloadText(source.filename, generated);
            const config = JSON.parse(localStorage.getItem("debridui-iptv-config") || "{}") as Record<string, unknown>;
            localStorage.setItem("debridui-iptv-config", JSON.stringify({ ...config, playlistUrl: source.url }));
            setPublicCount(channels.length);
            setMessage(channels.length.toLocaleString("de-CH") + " Sender aus " + source.label + " geladen. Die bereinigte M3U-Datei wurde erstellt; DebridUI öffnet jetzt die Quelle.");
            router.push("/iptv");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Senderliste konnte nicht erstellt werden.");
        } finally {
            setPublicLoading(false);
        }
    }

    function usePlaylist(addon: IptvAddon) {
        if (!addon.playlistUrl) return;
        try {
            const config = JSON.parse(localStorage.getItem("debridui-iptv-config") || "{}") as Record<string, unknown>;
            localStorage.setItem("debridui-iptv-config", JSON.stringify({ ...config, playlistUrl: addon.playlistUrl }));
            setMessage(addon.name + " wurde als IPTV-Quelle übernommen. Öffne jetzt IPTV.");
            router.push("/iptv");
        } catch {
            setError("Die IPTV-Einstellung konnte in diesem Browser nicht gespeichert werden.");
        }
    }

    return (
        <div className="space-y-6">
            <PageHeader title="WATCHED IPTV" description="WATCHED-Repositories entdecken und öffentliche Live-TV-Senderlisten ohne Xtream-Zugang einbinden." />

            <section className="space-y-3 rounded-xl border border-primary/30 p-4">
                <div className="flex items-center gap-2">
                    <Globe2 className="size-5 text-primary" />
                    <h2 className="font-semibold">Öffentliche Live-TV-Senderlisten</h2>
                </div>
                <p className="text-sm text-muted-foreground">
                    Erstelle automatisch eine M3U aus öffentlich gelisteten Sendern. Die Quelle liefert Sender-Metadaten wie Namen, Kategorien, Logos und – sofern vorhanden – EPG-Kennungen.
                </p>
                <div className="flex flex-wrap gap-2">
                    {(Object.keys(PUBLIC_PLAYLISTS) as PublicRegion[]).map((region) => (
                        <Button key={region} type="button" size="sm" variant={publicRegion === region ? "default" : "outline"} onClick={() => setPublicRegion(region)}>
                            {PUBLIC_PLAYLISTS[region].label}
                        </Button>
                    ))}
                </div>
                <Button onClick={loadPublicPlaylist} disabled={publicLoading}>
                    <ArrowDownToLine className={"size-4 " + (publicLoading ? "animate-pulse" : "")} />
                    {publicLoading ? "Sender werden geladen und M3U wird erstellt…" : "Senderliste laden & M3U erstellen"}
                </Button>
                {publicCount !== null && <p className="text-sm text-muted-foreground">{publicCount.toLocaleString("de-CH")} Sender verarbeitet.</p>}
                <p className="text-xs text-muted-foreground">
                    Quelle: iptv-org – öffentlich verfügbare Senderlisten. Nicht jeder Stream ist jederzeit oder in jeder Region erreichbar. Diese Liste enthält keine Freischaltung für Pay-TV; kostenpflichtige Sender funktionieren nur mit einem gültigen Anbieterzugang.
                </p>
            </section>

            <section className="space-y-3 rounded-xl border border-border/60 p-4">
                <div className="space-y-1">
                    <h2 className="font-medium">WATCHED-Repository</h2>
                    <p className="text-sm text-muted-foreground">Repository-Adresse eingeben oder das offizielle WATCHED-Repository verwenden.</p>
                </div>
                <Input value={repositoryUrl} onChange={(event) => setRepositoryUrl(event.target.value)} placeholder="https://addons.watched.com" />
                <Button onClick={discover} disabled={loading || !repositoryUrl.trim()}>
                    <RefreshCw className={"size-4 " + (loading ? "animate-spin" : "")} />
                    {loading ? "Repository wird durchsucht…" : "WATCHED-Add-ons laden"}
                </Button>
            </section>

            {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

            {iptv.length > 0 && (
                <section className="space-y-3">
                    <h2 className="font-semibold">IPTV-Add-ons</h2>
                    {iptv.map((addon, index) => (
                        <article key={addon.id || index} className="flex flex-col gap-3 rounded-xl border border-border/60 p-4 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 items-start gap-3">
                                <Tv className="mt-1 size-5 shrink-0 text-muted-foreground" />
                                <div className="min-w-0">
                                    <h3 className="font-medium">{addon.name || addon.id || "WATCHED IPTV-Add-on"}</h3>
                                    {addon.description && <p className="text-sm text-muted-foreground">{addon.description}</p>}
                                    <p className="mt-1 text-xs text-muted-foreground">{addon.version ? "Version " + addon.version + " · " : ""}{addon.playlistUrl ? "Playlist verfügbar" : addon.supportsIptvAction ? "Dynamische IPTV-Aktion (Signaturprotokoll erforderlich)" : "Keine unterstützte Playlist gefunden"}</p>
                                </div>
                            </div>
                            {addon.playlistUrl ? (
                                <Button size="sm" onClick={() => usePlaylist(addon)}>
                                    <ArrowDownToLine className="size-4" /> In DebridUI verwenden
                                </Button>
                            ) : (
                                <span className="text-xs text-muted-foreground">Noch nicht direkt ladbar</span>
                            )}
                        </article>
                    ))}
                </section>
            )}

            {addons.length > 0 && (
                <section className="space-y-2">
                    <h2 className="font-semibold">Entdeckte Add-ons ({addons.length})</h2>
                    <div className="grid gap-2 sm:grid-cols-2">
                        {addons.map((addon, index) => (
                            <div key={addon.id || index} className="rounded-lg border border-border/60 p-3">
                                <p className="font-medium text-sm">{addon.name || addon.id || "Add-on"}</p>
                                <p className="text-xs text-muted-foreground">{addon.type || "Unbekannter Typ"}{addon.version ? " · " + addon.version : ""}</p>
                                {addon.description && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{addon.description}</p>}
                            </div>
                        ))}
                    </div>
                </section>
            )}

            <p className="text-xs text-muted-foreground">
                WATCHED ist eine Add-on-Plattform und garantiert keine vollständige Senderliste. Dynamische IPTV-Aktionen werden erst nach vollständiger Implementierung des WATCHED-Signatur- und Task-Protokolls unterstützt. Öffentliche M3U-Senderlisten funktionieren unabhängig davon und benötigen keine Xtream-Zugangsdaten.
            </p>
        </div>
    );
}
