# Sichere IPTV-Neueinrichtung (nur autorisierte M3U-Quellen)

## Zweck und Grenzen

Diese Anleitung beschreibt eine saubere Neueinrichtung der IPTV-Konfiguration in DebridUI mit einer eigenen, autorisierten M3U-Playlist. Sie setzt **nicht** die serverseitige VXParser-Installation, deren SQLite-Datenbank oder Dateien zurück.

Ein GitHub-Branch ist nur eine Sicherung des Quellcodes. Er ist keine Sicherung der Laufzeitdaten.

## Was derzeit getrennt gespeichert wird

- Playlist-URL und EPG-URL: Browser-LocalStorage unter `debridui-iptv-config`.
- Senderliste: Browser-LocalStorage und IndexedDB unter `debridui-iptv-playlist`.
- Favoriten: Browser-LocalStorage unter `debridui-iptv-favorites`.
- EPG-Daten: IndexedDB unter `debridui-iptv-epg`.
- VXParser-SQLite und serverseitige Dateien: außerhalb dieser Browser-Speicher; mit den derzeit verfügbaren Render-Zugriffsrechten nicht les- oder sicher löschbar.

## Sicherer Ablauf

1. Vorhandene Playlist-URL und EPG-URL separat notieren, falls sie noch gebraucht werden.
2. Keine serverseitigen Dateien, Datenbanken oder Render-Dienste löschen oder neu starten.
3. Für den Neuaufbau eine M3U-URL verwenden, für deren Inhalte und Zugang der Betreiber ausdrücklich berechtigt ist.
4. Die neue Playlist in DebridUI eintragen und laden.
5. Erst nach erfolgreichem Laden prüfen, ob Sendernamen, Gruppen und Reihenfolge korrekt übernommen wurden.
6. EPG optional separat eintragen und laden.

## Aktueller technischer Hinderungsgrund

Die IPTV-Seite setzt bei fehlender Playlist-Konfiguration derzeit automatisch `/api/iptv/vxparser/playlist` als Standard. Ein einfaches Leeren des Browser-Speichers würde daher nicht in einen leeren Einrichtungsassistenten führen, sondern die interne VXParser-Playlist erneut laden.

Für einen echten sauberen Browser-Neustart ist eine kleine Codeänderung nötig: ein expliziter Einrichtungsstatus, der die automatische Standard-Playlist deaktiviert, bis eine neue autorisierte M3U-URL gespeichert wurde. Dieser Schritt darf nur die Browser-Konfiguration und Browser-Caches betreffen; er darf keine VXParser-SQLite-Dateien oder Serverdaten löschen.

## Nicht durchgeführt

- Keine Browserdaten wurden gelöscht.
- Keine VXParser-Datenbank oder Serverdatei wurde gelöscht.
- Kein Render-Upgrade, keine Produktionsänderung und kein Deployment wurden ausgelöst.
