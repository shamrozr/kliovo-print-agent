import { createHash, createPublicKey, verify } from "node:crypto";
import { getStore } from "../store/db";
import { canonicalKotGrant, type KotGrant } from "../store/kot-grant";

export interface KotRenderCache {
  protocol: 1;
  engine: { url: string; sha256: string; version: string };
  templates: Array<{ id: string; type: string; blocks: unknown }>;
  identity: Record<string, any>;
  fonts: Array<{ family: string; weight: number; url: string; sha256: string }>;
  assets?: Array<{ templateId: string; blockId: string | null; slot: "logo" | "image"; paperWidth: 58 | 80; widthBytes: number | null; heightDots: number | null; bytesBase64: string | null; fallback: string | null }>;
}
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function init() { getStore().exec("CREATE TABLE IF NOT EXISTS kot_render_cache (hash TEXT PRIMARY KEY, metadata TEXT NOT NULL, bundle TEXT NOT NULL, fonts TEXT NOT NULL)"); }
function assetUrl(serverUrl: string, target: string): string {
  const server = new URL(serverUrl), url = new URL(target, server);
  if (url.origin !== server.origin || !["http:", "https:"].includes(url.protocol)) throw new Error("Offline renderer asset must come from the paired server");
  return url.toString();
}
/** Signature binds every renderer, template, font and asset before code is cached. */
export async function cacheKotRenderer(grant: KotGrant, verificationKey: string, cache: KotRenderCache, serverUrl: string, deviceKey: string) {
  const signed = grant.body as KotGrant["body"] & { renderCacheHash?: string };
  if (!verify(null, Buffer.from(canonicalKotGrant(grant.body)), createPublicKey(verificationKey), Buffer.from(grant.sig, "base64"))) throw new Error("KOT_GRANT_SIGNATURE_INVALID");
  const hash = digest(canonicalKotGrant(cache));
  if (cache.protocol !== 1 || signed.renderCacheHash !== hash) throw new Error("KOT_RENDER_CACHE_TAMPERED");
  init(); if (getStore().prepare("SELECT 1 FROM kot_render_cache WHERE hash=?").get(hash)) return;
  const headers = { Authorization: `Bearer ${deviceKey}` };
  const bundleResponse = await fetch(assetUrl(serverUrl, cache.engine.url), { headers, signal: AbortSignal.timeout(20000) });
  if (!bundleResponse.ok) throw new Error("KOT_RENDER_ENGINE_UNAVAILABLE");
  const bundle = await bundleResponse.text();
  if (Buffer.byteLength(bundle) > 12 * 1024 * 1024 || digest(bundle) !== cache.engine.sha256) throw new Error("KOT_RENDER_ENGINE_HASH_MISMATCH");
  const fonts: Array<{ family: string; weight: number; bytes: string }> = [];
  for (const font of cache.fonts) {
    const response = await fetch(assetUrl(serverUrl, font.url), { headers, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error("KOT_RENDER_FONT_UNAVAILABLE");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 20 * 1024 * 1024 || digest(bytes) !== font.sha256) throw new Error("KOT_RENDER_FONT_HASH_MISMATCH");
    fonts.push({ family: font.family, weight: font.weight, bytes: Buffer.from(bytes).toString("base64") });
  }
  getStore().prepare("INSERT OR REPLACE INTO kot_render_cache(hash,metadata,bundle,fonts) VALUES (?,?,?,?)").run(hash,JSON.stringify(cache),bundle,JSON.stringify(fonts));
}
const loaded = new Map<string, Promise<any>>();
export async function loadKotRenderer(grant: KotGrant, suppliedCanvas?: any, suppliedImporter?: (url: string) => Promise<any>) {
  init();
  const hash = (grant.body as any).renderCacheHash;
  const cached = getStore().prepare("SELECT * FROM kot_render_cache WHERE hash=?").get(hash ?? "") as any;
  if (!cached) throw new Error("KOT_EXACT_RENDERER_NOT_CACHED: reconnect before printing this saved design");
  const metadata = JSON.parse(cached.metadata) as KotRenderCache;
  if (digest(canonicalKotGrant(metadata)) !== hash || digest(cached.bundle) !== metadata.engine.sha256) throw new Error("KOT_RENDER_CACHE_TAMPERED");
  let promise = loaded.get(metadata.engine.sha256);
  if (!promise) {
    // Native ESM loader avoids duplicating the cloud renderer or lowering it
    // through a TypeScript CommonJS require(data:) transformation.
    const importModule = suppliedImporter ?? new Function("url", "return import(url)") as (url: string) => Promise<any>;
    promise = importModule(`data:text/javascript;base64,${Buffer.from(cached.bundle).toString("base64")}`);
    loaded.set(metadata.engine.sha256, promise);
  }
  const engine = await promise;
  if (!engine.createCanvasScriptRaster || !engine.renderDocument || !engine.assemblePrintContext) throw new Error("KOT_RENDER_ENGINE_CAPABILITY_MISSING");
  let canvas = suppliedCanvas;
  if (!canvas) {
    try { canvas = require("@napi-rs/canvas"); }
    catch { throw new Error("KOT_NATIVE_RASTER_PROVIDER_UNAVAILABLE"); }
  }
  const aliases = new Map<string, string>();
  for (const font of JSON.parse(cached.fonts)) {
    const bound = metadata.fonts.find(entry => entry.family === font.family && entry.weight === font.weight);
    if (!bound || digest(Buffer.from(font.bytes,"base64")) !== bound.sha256) throw new Error("KOT_RENDER_FONT_HASH_MISMATCH");
    const alias = font.family === "script" || font.family === "noto-sans-arabic" ? `kliovo-script-${font.weight}` : `kliovo-face-${font.family}-${font.weight}`;
    if (!canvas.GlobalFonts.register(Buffer.from(font.bytes,"base64"),alias)) throw new Error("KOT_NATIVE_FONT_REGISTRATION_FAILED");
    aliases.set(`${font.family}:${font.weight}`,alias);
  }
  const scriptRaster = engine.createCanvasScriptRaster({ createCanvas: canvas.createCanvas, resolveFont: (options: any) => {
    const weight = options.bold ? 700 : 400;
    const family = options.family ?? "script";
    const alias = aliases.get(`${family}:${weight}`) ?? (family === "script" ? aliases.get(`noto-sans-arabic:${weight}`) : undefined);
    return alias ? `${options.fontPx}px "${alias}"` : null;
  } }, { strict: true });
  return { engine, metadata, scriptRaster };
}

/** Freeze the same pre-rasterized asset bands as the cloud, without remote image I/O. */
export function hydrateKotAssets(cache: KotRenderCache, templateId: string, paperWidth: 58 | 80) {
  const selected = (cache.assets ?? []).filter(asset => asset.templateId === templateId && asset.paperWidth === paperWidth);
  const band = (asset: NonNullable<KotRenderCache["assets"]>[number]) => asset.bytesBase64 && asset.widthBytes && asset.heightDots
    ? { bytes: new Uint8Array(Buffer.from(asset.bytesBase64, "base64")), widthBytes: asset.widthBytes, heightDots: asset.heightDots } : undefined;
  return { logoRaster: selected.find(asset => asset.slot === "logo") ? band(selected.find(asset => asset.slot === "logo")!) : undefined,
    imageRasters: Object.fromEntries(selected.filter(asset => asset.slot === "image" && asset.blockId).map(asset => [asset.blockId!, band(asset)]).filter(([, value]) => value !== undefined)) };
}
/** JSON storage keeps bands encoded; restore their exact bytes for historical copies. */
export function hydrateStoredKotRequest(request: any) {
 const band = (asset: any) => asset?.bytesBase64 ? { ...asset, bytes: new Uint8Array(Buffer.from(asset.bytesBase64,"base64")) } : asset;
 return { ...request, renderedAt: new Date(request.renderedAt), context: { ...request.context,
  logoRaster: band(request.context?.logoRaster), imageRasters: Object.fromEntries(Object.entries(request.context?.imageRasters ?? {}).map(([key,value]) => [key,band(value)])) } };
}
export function freezeKotRenderRequest(request: any) {
 return JSON.parse(JSON.stringify(request, (_key,value) => value && value.bytes instanceof Uint8Array ? { ...value, bytes: undefined, bytesBase64: Buffer.from(value.bytes).toString("base64") } : value));
}
