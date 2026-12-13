"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownToLine, RefreshCw, Tv } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseM3U } from "@/lib/iptv/m3u";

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
            <PageHeader title="WATCHED IPTV" description="Vavoo.to und Kool.to als Live-TV-Quellen prüfen und die WATCHED-/MediaURL-Anbindung weiterentwickeln – ohne Xtream-Zugangsdaten." />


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
                Ziel sind die Live-TV-Kataloge von Vavoo.to und Kool.to. Die bisherige WATCHED-Erkennung liest MediaURL-Add-on-Metadaten; sie kann diese Portale noch nicht automatisch als abspielbare Senderquelle auflösen. Eine Anbindung wird nur über unterstützte, rechtmässige Schnittstellen umgesetzt – ohne Signatur- oder Pay-TV-Schutz zu umgehen.
            </p>
        </div>
    );
}
