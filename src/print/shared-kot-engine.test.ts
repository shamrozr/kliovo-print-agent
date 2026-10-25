import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ db: null as any }));
vi.mock('../store/db', () => ({ getStore: () => state.db }));
import { cacheKotRenderer, loadKotRenderer, hydrateKotAssets, freezeKotRenderRequest, hydrateStoredKotRequest } from './shared-kot-engine';
import { canonicalKotGrant, validateKotGrant } from '../store/kot-grant';
const root='/Users/shamrozakram/Desktop/KLIOVO/Kliovo-Dine-kot-implementation';
const bundle=readFileSync(root+'/dist/till-engine/print-engine.js','utf8');
const font=readFileSync(root+'/public/label-fonts/NotoSansArabic-Regular.ttf');
const hash=(value:any)=>createHash('sha256').update(value).digest('hex');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const key=publicKey.export({format:'pem',type:'spki'}).toString();
const principal={creatorUserId:'cashier',assignedStaffId:null,terminalId:'terminal',category:'dine_in',action:'created' as const};
function fixture() {
 const cache:any={protocol:1,engine:{url:'/engine',sha256:hash(bundle),version:'test'},templates:[],identity:{},fonts:[{family:'script',weight:400,url:'/font',sha256:hash(font)}],assets:[{templateId:'t',blockId:null,slot:'logo',paperWidth:80,widthBytes:1,heightDots:1,bytesBase64:'gA==',fallback:null}]};
 const body:any={protocol:1,tenantId:'tenant',deviceId:'device',terminalId:'terminal',ownerEpoch:'epoch',revision:'rev',scope:'born_offline_only',issuedAt:'2026-01-01',expiresAt:'2099-01-01',decisions:[{...principal,allowed:true,printerId:'p',templateId:'t'}],printerIds:['p'],templateIds:['t'],renderCacheHash:hash(canonicalKotGrant(cache))};
 const grant={body,sig:sign(null,Buffer.from(canonicalKotGrant(body)),privateKey).toString('base64')};
 return {cache,grant};
}
beforeEach(()=>{state.db=new DatabaseSync(':memory:');vi.stubGlobal('fetch',vi.fn(async(url:string)=>new Response(url.endsWith('/engine')?bundle:font)));});
afterEach(()=>{state.db.close();vi.unstubAllGlobals();});
it('loads the hash-bound shared cloud renderer with native script provider and frozen asset bands',async()=>{
 const {cache,grant}=fixture();await cacheKotRenderer(grant,key,cache,'https://fixture.invalid','fixture-device-key');
 const canvas=createRequire(root+'/package.json')('@napi-rs/canvas');
 const {engine,scriptRaster}=await loadKotRenderer(grant,canvas,url=>import(/* @vite-ignore */ url));
 const corpus=JSON.parse(readFileSync(root+'/docs/desktop-pos/golden/print-corpus/01-kitchen-ticket-station.json','utf8'));
 const request={...corpus.pure,renderedAt:new Date(corpus.pure.renderedAt),context:{...corpus.pure.context,kotNumber:2,kotStatus:'added_items'}};
 const result=engine.renderDocument({...request,scriptRaster});
 expect(result.supported).toBe(true);expect(result.bands).toHaveLength(0);
 expect(Buffer.from(result.bytes).toString('utf8')).toContain('KOT #2');
 expect(Buffer.from(result.bytes).toString('utf8')).toContain('ADDED ITEMS');
 const raster=scriptRaster([{text:'اردو کچن',align:'left'}],{fontPx:24,bold:false,columnDots:576,totalCols:48,paperDots:576});
 expect(raster.bands[0].bytes.length).toBeGreaterThan(0);
 const assets=hydrateKotAssets(cache,'t',80);expect([...assets.logoRaster!.bytes]).toEqual([128]);
 const restored=hydrateStoredKotRequest(freezeKotRenderRequest({...request,context:{...request.context,...assets}}));
 expect([...restored.context.logoRaster.bytes]).toEqual([128]);
 expect(restored.renderedAt).toBeInstanceOf(Date);
});
it('rejects tampered signed metadata before downloading or evaluating code',async()=>{
 const {cache,grant}=fixture();cache.identity={name:'changed'};
 await expect(cacheKotRenderer(grant,key,cache,'https://fixture.invalid','key')).rejects.toThrow('KOT_RENDER_CACHE_TAMPERED');
 expect(fetch).not.toHaveBeenCalled();
});
it('rejects tampered renderer bytes and non-paired origins',async()=>{
 const {cache,grant}=fixture();vi.stubGlobal('fetch',vi.fn(async()=>new Response('tampered')));
 await expect(cacheKotRenderer(grant,key,cache,'https://fixture.invalid','key')).rejects.toThrow('KOT_RENDER_ENGINE_HASH_MISMATCH');
 cache.engine.url='https://other.invalid/code';grant.body.renderCacheHash=hash(canonicalKotGrant(cache));grant.sig=sign(null,Buffer.from(canonicalKotGrant(grant.body)),privateKey).toString('base64');
 await expect(cacheKotRenderer(grant,key,cache,'https://fixture.invalid','key')).rejects.toThrow('paired server');
});
it('signed policy requires exact principal, device, time and explicit ON',()=>{
 const {grant}=fixture();const binding={deviceId:'device',terminalId:'terminal',orderId:'order',origin:'offline',principal};
 expect(validateKotGrant(grant,key,binding)).toMatchObject({allowed:true});
 expect(()=>validateKotGrant(grant,key,{...binding,deviceId:'other'})).toThrow('WRONG_DEVICE');
 expect(()=>validateKotGrant(grant,key,{...binding,principal:{...principal,creatorUserId:'other'}})).toThrow('CONTEXT_MISSING');
 grant.body.issuedAt='invalid';grant.sig=sign(null,Buffer.from(canonicalKotGrant(grant.body)),privateKey).toString('base64');
 expect(()=>validateKotGrant(grant,key,binding)).toThrow('WRONG_DEVICE');
});
