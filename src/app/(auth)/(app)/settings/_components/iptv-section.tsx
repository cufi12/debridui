"use client";

import { useEffect, useState } from "react";
import { SectionDivider } from "@/components/layout/section-divider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

const STORAGE_KEY = "debridui-iptv-config";

type IPTVSettings = {
    playlistUrl?: string;
    epgUrl?: string;
    vxparserUrl?: string;
    vxparserUsername?: string;
    vxparserPassword?: string;
    playerMode?: "auto" | "native" | "external";
    externalPlayer?: "vlc" | "mx" | "just" | "kodi";
    autoplay?: boolean;
    startMuted?: boolean;
};

export function IPTVSettingsSection() {
    const [settings, setSettings] = useState<IPTVSettings>({});
    const [ready, setReady] = useState(false);
    const [vxparserMessage, setVxparserMessage] = useState("");

    useEffect(() => {
        try {
            setSettings(JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as IPTVSettings);
        } catch {
            setSettings({});
        }
        setReady(true);
    }, []);

    function update(patch: Partial<IPTVSettings>) {
        setSettings((current) => {
            const next = { ...current, ...patch };
            localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
            return next;
        });
    }

    return (
        <section className="space-y-4">
            <SectionDivider label="IPTV" />
            <p className="text-sm text-muted-foreground">
                Playlist, EPG und Wiedergabeoptionen. Die Zugangsdaten werden lokal in diesem Browser gespeichert.
            </p>
            <div className="space-y-3 rounded-sm border border-border/50 p-3">
                <div className="space-y-1">
                    <Label>VXParser – VAVOO Live TV</Label>
                    <p className="text-xs text-muted-foreground">
                        Verbinde deinen laufenden VXParser über die Xtream-Schnittstelle. Die Zugangsdaten bleiben lokal
                        in diesem Browser.
                    </p>
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="vxparser-url">VXParser-Serveradresse</Label>
                    <Input
                        id="vxparser-url"
                        type="url"
                        placeholder="https://dein-vxparser-server.example"
                        value={settings.vxparserUrl || ""}
                        disabled={!ready}
                        onChange={(event) => update({ vxparserUrl: event.target.value })}
                    />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="vxparser-username">Xtream-Benutzername</Label>
                    <Input
                        id="vxparser-username"
                        autoComplete="username"
                        value={settings.vxparserUsername || ""}
                        disabled={!ready}
                        onChange={(event) => update({ vxparserUsername: event.target.value })}
                    />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="vxparser-password">Xtream-Passwort</Label>
                    <Input
                        id="vxparser-password"
                        type="password"
                        autoComplete="current-password"
                        value={settings.vxparserPassword || ""}
                        disabled={!ready}
                        onChange={(event) => update({ vxparserPassword: event.target.value })}
                    />
                </div>
                <Button
                    type="button"
                    className="w-full"
                    disabled={
                        !ready ||
                        !settings.vxparserUrl?.trim() ||
                        !settings.vxparserUsername?.trim() ||
                        !settings.vxparserPassword
                    }
                    onClick={() => {
                        try {
                            const base = new URL(settings.vxparserUrl!.trim());
                            if (base.protocol !== "http:" && base.protocol !== "https:") {
                                throw new Error("Bitte eine HTTP- oder HTTPS-Adresse verwenden.");
                            }
                            base.pathname = `${base.pathname.replace(/\/$/, "")}/get.php`;
                            base.search = "";
                            base.searchParams.set("username", settings.vxparserUsername!.trim());
                            base.searchParams.set("password", settings.vxparserPassword!);
                            base.searchParams.set("type", "m3u_plus");
                            base.searchParams.set("output", "hls");
                            const playlistUrl = base.toString();
                            const epg = new URL(playlistUrl);
                            epg.pathname = epg.pathname.replace(/get\.php$/i, "xmltv.php");
                            epg.search = "";
                            epg.searchParams.set("username", settings.vxparserUsername!.trim());
                            epg.searchParams.set("password", settings.vxparserPassword!);
                            update({ playlistUrl, epgUrl: epg.toString() });
                            setVxparserMessage("VXParser-Verbindung gespeichert. Öffne IPTV und lade die Senderliste.");
                        } catch (error) {
                            setVxparserMessage(
                                error instanceof Error ? error.message : "VXParser-Adresse ist ungültig."
                            );
                        }
                    }}>
                    VXParser verbinden
                </Button>
                {vxparserMessage && (
                    <p className="text-xs text-muted-foreground" role="status">
                        {vxparserMessage}
                    </p>
                )}
            </div>
            <div className="space-y-1.5">
                <Label htmlFor="iptv-playlist-url">M3U-Playlist-URL</Label>
                <Input
                    id="iptv-playlist-url"
                    type="url"
                    placeholder="https://…"
                    value={settings.playlistUrl || ""}
                    disabled={!ready}
                    onChange={(event) => update({ playlistUrl: event.target.value })}
                />
            </div>
            <div className="space-y-1.5">
                <Label htmlFor="iptv-epg-url">EPG-URL (XMLTV)</Label>
                <Input
                    id="iptv-epg-url"
                    type="url"
                    placeholder="https://…"
                    value={settings.epgUrl || ""}
                    disabled={!ready}
                    onChange={(event) => update({ epgUrl: event.target.value })}
                />
            </div>
            <div className="space-y-1.5">
                <Label>Player</Label>
                <Select
                    value={settings.playerMode || "auto"}
                    onValueChange={(value) => update({ playerMode: value as IPTVSettings["playerMode"] })}>
                    <SelectTrigger className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="auto">Automatisch (HLS.js)</SelectItem>
                        <SelectItem value="native">Browser-Player (nativ)</SelectItem>
                        <SelectItem value="external">Externer Android-Player</SelectItem>
                    </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                    Automatisch nutzt HLS.js für HLS-Streams. Nativ überlässt die Wiedergabe dem Browser. Extern öffnet
                    die Stream-Adresse in einem neuen Tab.
                </p>
            </div>
            <div className="space-y-1.5">
                <Label>Android-Player für externe Wiedergabe</Label>
                <Select
                    value={settings.externalPlayer || "vlc"}
                    onValueChange={(value) => update({ externalPlayer: value as IPTVSettings["externalPlayer"] })}>
                    <SelectTrigger className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="vlc">VLC</SelectItem>
                        <SelectItem value="mx">MX Player</SelectItem>
                        <SelectItem value="just">Just (Video) Player</SelectItem>
                        <SelectItem value="kodi">Kodi</SelectItem>
                    </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                    Die gewählte App muss auf dem Android-Gerät installiert sein.
                </p>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-sm border border-border/50 p-3">
                <div className="space-y-0.5">
                    <Label htmlFor="iptv-autoplay">Automatisch abspielen</Label>
                    <p className="text-xs text-muted-foreground">Sender direkt nach Auswahl starten</p>
                </div>
                <Switch
                    id="iptv-autoplay"
                    checked={settings.autoplay ?? true}
                    onCheckedChange={(checked) => update({ autoplay: checked })}
                />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-sm border border-border/50 p-3">
                <div className="space-y-0.5">
                    <Label htmlFor="iptv-muted">Stumm starten</Label>
                    <p className="text-xs text-muted-foreground">Hilft bei Browsern, die Autoplay mit Ton blockieren</p>
                </div>
                <Switch
                    id="iptv-muted"
                    checked={settings.startMuted ?? false}
                    onCheckedChange={(checked) => update({ startMuted: checked })}
                />
            </div>
        </section>
    );
}
