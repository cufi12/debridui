"use client";

import { useEffect, useMemo, useState } from "react";
import { Download, Loader2, PackagePlus, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { BundleManifestSchema, type BundleManifest } from "@/lib/iptv/bundle-manifest";
import { exportBundleM3U } from "@/lib/iptv/bundle-export";
import { parseM3U } from "@/lib/iptv/m3u";

const STORAGE_KEY = "debridui-iptv-bundles-v1";
const MAX_MANIFEST_CHARS = 64 * 1024;
const MAX_SAVED_BUNDLES = 50;

function downloadText(filename: string, content: string, type: string) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
}

export default function IPTVBundlePage() {
    const [bundles, setBundles] = useState<BundleManifest[]>([]);
    const [manifestText, setManifestText] = useState("");
    const [error, setError] = useState("");
    const [ready, setReady] = useState(false);
    const [exportingBundleId, setExportingBundleId] = useState<string | null>(null);

    useEffect(() => {
        try {
            const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
            if (Array.isArray(stored)) {
                const valid: BundleManifest[] = [];
                let rejected = 0;
                for (const item of stored.slice(0, MAX_SAVED_BUNDLES)) {
                    const result = BundleManifestSchema.safeParse(item);
                    if (result.success) valid.push(result.data);
                    else rejected += 1;
                }
                setBundles(valid);
                if (rejected || stored.length > MAX_SAVED_BUNDLES) {
                    setError(`${rejected} ungültige oder überzählige Bundle-Einträge wurden übersprungen.`);
                }
            } else {
                setError("Gespeicherte Bundles haben ein ungültiges Format.");
            }
        } catch {
            setError("Gespeicherte Bundles konnten nicht gelesen werden. Bitte Browser-Speicher prüfen.");
        } finally {
            setReady(true);
        }
    }, []);

    useEffect(() => {
        if (!ready) return;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(bundles));
        } catch {
            setError("Bundles konnten nicht im Browser gespeichert werden. Bitte Speicherplatz freigeben.");
        }
    }, [bundles, ready]);

    const sourceCount = useMemo(() => bundles.reduce((sum, bundle) => sum + bundle.sources.length, 0), [bundles]);

    function importBundle() {
        setError("");
        try {
            if (manifestText.length > MAX_MANIFEST_CHARS) {
                throw new Error("Das Bundle-Manifest ist grösser als 64 KB.");
            }
            if (bundles.length >= MAX_SAVED_BUNDLES) {
                throw new Error(`Maximal ${MAX_SAVED_BUNDLES} Bundles können gespeichert werden.`);
            }
            const bundle = BundleManifestSchema.parse(JSON.parse(manifestText));
            if (bundles.some((item) => item.id === bundle.id)) {
                throw new Error("Ein Bundle mit dieser ID ist bereits vorhanden.");
            }
            setBundles((current) => [...current, bundle]);
            setManifestText("");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Bundle konnte nicht importiert werden.");
        }
    }

    async function exportMergedBundle(bundle: BundleManifest) {
        setError("");
        setExportingBundleId(bundle.id);
        try {
            const merged = [];
            const seenUrls = new Set<string>();
            let totalBytes = 0;
            for (const source of bundle.sources) {
                const response = await fetch(`/api/iptv/proxy?url=${encodeURIComponent(source.playlistUrl)}`, {
                    cache: "no-store",
                });
                if (!response.ok) {
                    const data = (await response.json().catch(() => ({}))) as { error?: string };
                    throw new Error(data.error || `Quelle "${source.name}" konnte nicht geladen werden.`);
                }
                const text = await response.text();
                totalBytes += new TextEncoder().encode(text).byteLength;
                if (totalBytes > 25 * 1024 * 1024) {
                    throw new Error("Das zusammengeführte Bundle überschreitet das Limit von 25 MB.");
                }
                for (const channel of parseM3U(text)) {
                    if (seenUrls.has(channel.url)) continue;
                    seenUrls.add(channel.url);
                    merged.push({
                        ...channel,
                        group: channel.group === "Weitere Sender" ? source.category || source.name : channel.group,
                    });
                    if (merged.length > 25000) {
                        throw new Error("Das Bundle enthält mehr als 25.000 Sender.");
                    }
                }
            }
            if (!merged.length) throw new Error("In den Bundle-Quellen wurden keine Sender gefunden.");
            const epgUrl = bundle.sources.find((source) => source.epgUrl)?.epgUrl;
            downloadText(`${bundle.id}.m3u`, exportBundleM3U(merged, { epgUrl }), "audio/x-mpegurl;charset=utf-8");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Bundle-Playlist konnte nicht erstellt werden.");
        } finally {
            setExportingBundleId(null);
        }
    }

    return (
        <div className="space-y-6">
            <PageHeader title="IPTV-Bundles" description="Eigene, autorisierte IPTV-Quellen in Bundles organisieren." />
            <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border p-4"><p className="text-sm text-muted-foreground">Bundles</p><p className="text-2xl font-semibold">{bundles.length}</p></div>
                <div className="rounded-lg border p-4"><p className="text-sm text-muted-foreground">Quellen</p><p className="text-2xl font-semibold">{sourceCount}</p></div>
                <div className="rounded-lg border p-4"><p className="text-sm text-muted-foreground">Speicherung</p><p className="text-sm font-medium">Lokal im Browser</p></div>
            </div>
            <section className="space-y-3 rounded-lg border p-4">
                <div className="flex items-center gap-2"><PackagePlus className="size-5" /><h2 className="font-semibold">Bundle importieren</h2></div>
                <p className="text-sm text-muted-foreground">Füge ein DebridUI-Bundle-Manifest im JSON-Format ein. Es werden nur HTTPS-Playlist- und EPG-Adressen ohne eingebettete Zugangsdaten akzeptiert. Es wird kein fremder Code ausgeführt.</p>
                <textarea value={manifestText} onChange={(event) => setManifestText(event.target.value.slice(0, MAX_MANIFEST_CHARS + 1))} maxLength={MAX_MANIFEST_CHARS + 1} rows={9} spellCheck={false} placeholder={`{\n  "schemaVersion": 1,\n  "id": "mein-bundle",\n  "name": "Meine Sender",\n  "sources": [{\n    "id": "quelle-1",\n    "name": "Meine Playlist",\n    "type": "m3u",\n    "playlistUrl": "https://example.org/playlist.m3u"\n  }]\n}`} className="w-full rounded-md border bg-background p-3 font-mono text-xs" />
                <Button onClick={importBundle} disabled={!manifestText.trim()}><PackagePlus className="mr-2 size-4" />Bundle hinzufügen</Button>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </section>
            <section className="space-y-3">
                <h2 className="font-semibold">Gespeicherte Bundles</h2>
                {!bundles.length ? <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">Noch keine Bundles vorhanden.</p> : bundles.map((bundle) => (
                    <article key={bundle.id} className="space-y-3 rounded-lg border p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div><h3 className="font-medium">{bundle.name}</h3><p className="text-xs text-muted-foreground">{bundle.id} · {bundle.sources.length} Quellen</p>{bundle.description && <p className="mt-1 text-sm text-muted-foreground">{bundle.description}</p>}</div>
                            <div className="flex flex-wrap gap-2">
                                <Button size="sm" variant="outline" onClick={() => void exportMergedBundle(bundle)} disabled={exportingBundleId !== null}><Loader2 className={exportingBundleId === bundle.id ? "mr-2 size-4 animate-spin" : "mr-2 size-4"} />{exportingBundleId === bundle.id ? "Lädt Quellen…" : "Playlist zusammenführen"}</Button>
                                <Button size="sm" variant="outline" onClick={() => downloadText(`${bundle.id}.json`, JSON.stringify(bundle, null, 2), "application/json")}><Download className="mr-2 size-4" />JSON exportieren</Button>
                                <Button size="icon" variant="ghost" aria-label="Bundle löschen" onClick={() => setBundles((current) => current.filter((item) => item.id !== bundle.id))}><Trash2 className="size-4" /></Button>
                            </div>
                        </div>
                        <div className="divide-y rounded-md border">
                            {bundle.sources.map((source) => <div key={source.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"><div><p className="font-medium">{source.name}</p><p className="text-xs text-muted-foreground">{source.category || "Ohne Kategorie"} · M3U</p></div><span className="max-w-full truncate text-xs text-muted-foreground">{new URL(source.playlistUrl).host}</span></div>)}
                        </div>
                    </article>
                ))}
            </section>
            <p className="text-xs text-muted-foreground">Hinweis: Dies ist das eigene DebridUI-Bundle-Format, noch kein vollständiger Import von WATCHED/Rokkr-Bundle-URLs. Zugangsdaten und kostenpflichtige Sender müssen über einen Anbieter bezogen werden, für den du eine gültige Berechtigung hast.</p>
        </div>
    );
}
