import {DatabaseSync} from 'node:sqlite';
import {readFileSync,existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({db:null as any}));vi.mock('../store/db',()=>({getStore:()=>state.db}));
import {cacheKotRenderer,loadKotRenderer} from './shared-kot-engine';
const fixturePath=process.env.KOT_MINT_RENDER_FIXTURE;
const root=process.env.KOT_DINE_ENGINE_ROOT ?? '/Users/shamrozakram/Desktop/KLIOVO/Kliovo-Dine-kot-implementation';
beforeEach(()=>{state.db=new DatabaseSync(':memory:');});afterEach(()=>{state.db.close();vi.unstubAllGlobals();});
it.skipIf(!fixturePath)('actual server-minted signed cache reaches the native shared Urdu/custom renderer without a substituted font/design',async()=>{
 if(!existsSync(fixturePath!))throw new Error('Explicit mint smoke fixture is missing');
 const fixture=JSON.parse(readFileSync(fixturePath!,'utf8'));
 const template=fixture.renderCache.templates[0];expect(template).toBeTruthy();
 expect(fixture.renderCache.fonts).toEqual(expect.arrayContaining([expect.objectContaining({family:'script',weight:400}),expect.objectContaining({family:'script',weight:700})]));
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{const path=new URL(url).pathname;return new Response(path.includes('print-engine') ? readFileSync(root+'/dist/till-engine/print-engine.js') : readFileSync(root+'/public'+path));}));
 await cacheKotRenderer(fixture.grant,fixture.verificationKey,fixture.renderCache,'https://fixture.invalid','fixture-key');
 const canvas=createRequire(root+'/package.json')('@napi-rs/canvas');
 const {engine,metadata,scriptRaster}=await loadKotRenderer(fixture.grant,canvas,url=>import(/* @vite-ignore */ url));
 const now=new Date(fixture.grant.body.issuedAt);const snapshot={schema:1,status:'new_order',comboNames:{},items:[{id:'food',name:'اردو چکن',quantity:1,modifiers:[],notes:'گرم',kitchenStatus:'pending',sentAt:null}]};
 const context=engine.assemblePrintContext({paperWidth:80,isKitchenTicket:true,kotNumber:1,kotStatus:'new_order',kotSnapshot:snapshot,kotScope:null,identity:metadata.identity,order:{id:'fixture-order',referenceNumber:'OFF-FIXTURE',createdAt:now,source:'dine_in',fulfillmentType:'dine_in',fields:{},orderItems:snapshot.items,orderPayments:[],paymentLines:[]},appUrl:'',now});
 const result=engine.renderDocument({kind:'kitchen_ticket',template,context,printer:{paperWidth:80,printerMode:'receipt'},renderedAt:now,timezone:metadata.identity.timezone,scriptRaster});
 expect(result.supported).toBe(true);expect(result.bands).toHaveLength(0);expect(result.bytes.length).toBeGreaterThan(100);expect(Buffer.from(result.bytes).toString('utf8')).toContain('KOT #1');
 // Shared server factory and native cache provider consume the same engine,
 // exact font aliases and immutable context. Their bytes must agree.
 const aliases=new Map(metadata.fonts.map((font:any)=>[`${font.family}:${font.weight}`,font.family==='script'?`kliovo-script-${font.weight}`:`kliovo-face-${font.family}-${font.weight}`]));
 const serverProvider=engine.createCanvasScriptRaster({createCanvas:canvas.createCanvas,resolveFont:(options:any)=>{const alias=aliases.get(`${options.family ?? 'script'}:${options.bold?700:400}`);return alias?`${options.fontPx}px "${alias}"`:null;}},{strict:true});
 const server=engine.renderDocument({kind:'kitchen_ticket',template,context,printer:{paperWidth:80,printerMode:'receipt'},renderedAt:now,timezone:metadata.identity.timezone,scriptRaster:serverProvider});expect(Buffer.from(result.bytes)).toEqual(Buffer.from(server.bytes));
});
