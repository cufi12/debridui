import { z } from "zod";

const publicHttpsUrl = z.string().url().refine((value) => {
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (url.protocol !== "https:" || url.username || url.password) return false;
        if (
            !host ||
            host === "localhost" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host === "::1" ||
            host === "::" ||
            host.startsWith("::ffff:") ||
            host === "0.0.0.0" ||
            host.startsWith("fc") ||
            host.startsWith("fd") ||
            host.startsWith("fe80:")
        ) return false;
        const octets = host.split(".").map(Number);
        if (
            octets.length === 4 &&
            octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
        ) {
            const [a, b] = octets;
            if (
                a === 0 ||
                a === 10 ||
                a === 127 ||
                (a === 169 && b === 254) ||
                (a === 172 && b >= 16 && b <= 31) ||
                (a === 192 && b === 168) ||
                a >= 224
            ) return false;
        }
        return true;
    } catch {
        return false;
    }
}, "Nur öffentliche HTTPS-Adressen ohne Zugangsdaten sind erlaubt.");

const BundleSourceSchema = z.object({
    id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().min(1).max(120),
    type: z.literal("m3u"),
    playlistUrl: publicHttpsUrl,
    epgUrl: publicHttpsUrl.optional(),
    category: z.string().max(80).optional(),
});

export const BundleManifestSchema = z.object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().min(1).max(120),
    description: z.string().max(500).optional(),
    sources: z.array(BundleSourceSchema).min(1).max(30),
}).strict().superRefine((bundle, context) => {
    const ids = new Set<string>();
    for (const [index, source] of bundle.sources.entries()) {
        if (ids.has(source.id)) {
            context.addIssue({
                code: "custom",
                path: ["sources", index, "id"],
                message: "Quellen-IDs müssen innerhalb eines Bundles eindeutig sein.",
            });
        }
        ids.add(source.id);
    }
});

export type BundleManifest = z.infer<typeof BundleManifestSchema>;
export type BundleSource = BundleManifest["sources"][number];

/**
 * Parses declarative bundle metadata only. It never downloads a playlist,
 * executes add-on code, resolves stream URLs, or grants access to a channel.
 * A server-side importer must independently enforce DNS/IP SSRF protections.
 */
export function parseBundleManifest(input: unknown): BundleManifest {
    return BundleManifestSchema.parse(input);
}
