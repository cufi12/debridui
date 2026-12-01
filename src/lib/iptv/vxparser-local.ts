const VXPARSER_ORIGIN = (process.env.VXPARSER_INTERNAL_URL || "http://127.0.0.1:8080").replace(/\/$/, "");

export const VXPARSER_INTERNAL_USERNAME = process.env.VXPARSER_INTERNAL_USERNAME || "debridui";
export const VXPARSER_INTERNAL_PASSWORD = process.env.VXPARSER_INTERNAL_PASSWORD || "pass";

export function vxParserUrl(path: string): string {
    const url = new URL(path.replace(/^\//, ""), VXPARSER_ORIGIN + "/");
    url.searchParams.set("username", VXPARSER_INTERNAL_USERNAME);
    url.searchParams.set("password", VXPARSER_INTERNAL_PASSWORD);
    return url.toString();
}
