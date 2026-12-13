"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownToLine, ExternalLink, RefreshCw, Tv } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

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

const BUILT_IN_SOURCES = [
    {
        id: "vavoo",
        name: "Vavoo.to",
        domain: "https://vavoo.to/",
        apiDomain: "kool.to",
        description: "Live-TV-Katalog nach Ländern und Sendergruppen.",
    },
    {
        id: "kool",
        name: "Kool.to",
        domain: "https://kool.to/",
        apiDomain: "kool.to",
        description: "MediaHubMX-Katalog- und Auflösungsdienst für Live-TV.",
    },
];

export default function WatchedIPTVPage() {
    const router = useRouter();
    const [repositoryUrl, setRepositoryUrl] = useState("https://addons.watched.com");
    const [addons, setAddons] = useState<WatchedAddon[]>([]);
    const [iptv, setIptv] = useState<IptvAddon[]>([]);
    const [loading, setLoading] = useState(false);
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
            <PageHeader title="Live-TV · Vavoo / Kool" description="Vavoo.to und Kool.to sind feste Quellen in DebridUI – unabhängig von der WATCHED-Repository-Suche und ohne Xtream-Zugangsdaten." />

            <section className="space-y-3">
                <div>
                    <h2 className="font-semibold">Eingebaute Live-TV-Quellen</h2>
                    <p className="text-sm text-muted-foreground">Diese beiden Quellen bleiben dauerhaft hier verfügbar.</p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                    {BUILT_IN_SOURCES.map((source) => (
                        <article key={source.id} className="space-y-3 rounded-xl border border-border/60 p-4">
                            <div className="flex items-center gap-3">
                                <Tv className="size-5 shrink-0 text-muted-foreground" />
                                <div>
                                    <h3 className="font-medium">{source.name}</h3>
                                    <p className="text-xs text-muted-foreground">{source.domain}</p>
                                </div>
                            </div>
                            <p className="text-sm text-muted-foreground">{source.description}</p>
                            <p className="text-xs text-muted-foreground">Quelle eingebaut · Senderkatalog/Wiedergabe noch nicht verbunden</p>
                            <a className="inline-flex items-center gap-2 text-sm underline underline-offset-4" href={source.domain} target="_blank" rel="noreferrer">
                                Portal öffnen <ExternalLink className="size-3" />
                            </a>
                        </article>
                    ))}
                </div>
            </section>

            <section className="space-y-3 rounded-xl border border-border/60 p-4">
                <div className="space-y-1">
                    <h2 className="font-medium">WATCHED-Repository (optional)</h2>
                    <p className="text-sm text-muted-foreground">Zusätzliche MediaURL-Add-ons entdecken. Vavoo.to und Kool.to benötigen diese Suche nicht.</p>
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
                    <h2 className="font-semibold">WATCHED-IPTV-Add-ons</h2>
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
                Für den echten Senderkatalog und HLS-Auflösung wird ein autorisierter MediaHubMX-Zugriff benötigt. DebridUI wird keine fremden App-Identitäten vortäuschen und keine Pay-TV-Sperren umgehen. Sobald eine unterstützte Zugriffsmethode verfügbar ist, werden Länder, Kategorien, Senderlogos, EPG und M3U-Export daran angebunden.
            </p>
        </div>
    );
}
