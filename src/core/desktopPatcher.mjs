import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DESKTOP_PATCH_MARKER = '/*oc-cfg-patch-v5*/';
const LEGACY_PATCH_MARKERS = [
  '/*oc-cfg-patch-v1*/',
  '/*oc-cfg-patch-v2*/',
  '/*oc-cfg-patch-v3*/',
  '/*oc-cfg-patch-v4*/',
];
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHARED_CORE_MODULES = [
  'jsonc.mjs',
  'paths.mjs',
  'modelClassifier.mjs',
  'presets.mjs',
  'providerClient.mjs',
  'opencodeCli.mjs',
  'codexPlugin.mjs',
  'codexAuth.mjs',
  'configStore.mjs',
  'providerSync.mjs',
  'fccAutoStart.mjs',
];
const DEFAULT_SOLID_EXPORTS = {
  createComponent: 'Kv',
  For: 'Rv',
  createSignal: 'ty',
};
const BLOCK_SIZE = 4 * 1024 * 1024;

export class DesktopPatcherError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DesktopPatcherError';
  }
}

export function resolveDefaultDesktopAsarPaths(
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir()
) {
  const candidates = [];
  const customPath = env?.OPENCODE_DESKTOP_ASAR?.trim();
  if (customPath) {
    candidates.push(customPath);
  }

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA ?? path.join(env?.USERPROFILE ?? homeDir ?? '', 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'ai.opencode.desktop', 'resources', 'app.asar'),
      path.join(localAppData, 'Programs', 'OpenCode', 'resources', 'app.asar')
    );
  } else if (platform === 'linux') {
    const dataHome = env?.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
    candidates.push(
      '/opt/OpenCode/resources/app.asar',
      '/opt/ai.opencode.desktop/resources/app.asar',
      '/usr/lib/opencode/resources/app.asar',
      '/usr/share/opencode/resources/app.asar',
      '/usr/lib/ai.opencode.desktop/resources/app.asar',
      path.join(dataHome, 'opencode-desktop', 'resources', 'app.asar'),
      path.join(dataHome, 'ai.opencode.desktop', 'resources', 'app.asar'),
      '/app/resources/app.asar'
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/OpenCode.app/Contents/Resources/app.asar',
      path.join(homeDir, 'Applications', 'OpenCode.app', 'Contents', 'Resources', 'app.asar')
    );
  }

  return Array.from(new Set(candidates.filter(Boolean)));
}

export function resolveDefaultDesktopAsarPath() {
  return resolveDefaultDesktopAsarPaths()[0] ?? '';
}

async function resolveExistingAsarPath(explicitPath) {
  if (explicitPath) {
    return explicitPath;
  }
  const candidates = resolveDefaultDesktopAsarPaths();
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Check next installed candidate.
    }
  }
  return candidates[0] ?? '';
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeFileIntegrity(buf) {
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(sha256Hex(buf));
  } else {
    for (let offset = 0; offset < buf.length; offset += BLOCK_SIZE) {
      blocks.push(sha256Hex(buf.subarray(offset, Math.min(buf.length, offset + BLOCK_SIZE))));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: sha256Hex(buf),
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

/**
 * Parse an ASAR archive header and collect packed file descriptors without loading
 * all 250MB into memory at once.
 */
export async function readAsarMetadata(asarPath) {
  const handle = await fs.open(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    await handle.read(prefix, 0, 16, 0);
    const headerDataLen = prefix.readUInt32LE(4);
    const jsonByteLen = prefix.readUInt32LE(12);
    const dataStart = 8 + headerDataLen;

    const headerBuf = Buffer.alloc(jsonByteLen);
    await handle.read(headerBuf, 0, jsonByteLen, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));

    const files = new Map();
    function walk(node, relPrefix = '') {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (entry.files) {
          walk(entry, relPath);
        } else {
          files.set(relPath, {
            size: Number(entry.size ?? 0),
            offset: entry.offset !== undefined ? Number(entry.offset) : 0,
            unpacked: Boolean(entry.unpacked),
            executable: Boolean(entry.executable),
          });
        }
      }
    }
    walk(header);

    return { header, dataStart, files };
  } finally {
    await handle.close();
  }
}

export async function readAsarFile(asarPath, relPath) {
  const meta = await readAsarMetadata(asarPath);
  const entry = meta.files.get(relPath);
  if (!entry || entry.unpacked) return null;
  const handle = await fs.open(asarPath, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    await handle.read(buf, 0, entry.size, meta.dataStart + entry.offset);
    return buf;
  } finally {
    await handle.close();
  }
}

/**
 * Rebuild a complete ASAR archive file on disk by streaming unmodified packed files
 * from `sourceAsarPath` and substituting buffers from `modifiedMap`.
 */
export async function writePatchedAsar(sourceAsarPath, destAsarPath, modifiedMap) {
  const meta = await readAsarMetadata(sourceAsarPath);
  const nextHeader = structuredClone(meta.header);
  const packedChunks = [];
  const seenPaths = new Set();
  let runningOffset = 0;

  const srcHandle = await fs.open(sourceAsarPath, 'r');
  try {
    async function rebuildTree(node, relPrefix = '') {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (entry.files) {
          await rebuildTree(entry, relPath);
          continue;
        }
        seenPaths.add(relPath);
        if (entry.unpacked) {
          continue;
        }
        let fileBuf;
        if (modifiedMap.has(relPath)) {
          fileBuf = modifiedMap.get(relPath);
        } else {
          const origSize = Number(entry.size ?? 0);
          const origOffset = Number(entry.offset ?? 0);
          fileBuf = Buffer.alloc(origSize);
          if (origSize > 0) {
            await srcHandle.read(fileBuf, 0, origSize, meta.dataStart + origOffset);
          }
        }
        entry.size = fileBuf.length;
        entry.offset = String(runningOffset);
        entry.integrity = computeFileIntegrity(fileBuf);
        runningOffset += fileBuf.length;
        packedChunks.push(fileBuf);
      }
    }
    await rebuildTree(nextHeader);
  } finally {
    await srcHandle.close();
  }

  for (const [relPath, fileBuf] of modifiedMap.entries()) {
    if (seenPaths.has(relPath)) continue;
    const parts = relPath.split('/').filter(Boolean);
    let cursor = nextHeader;
    for (let i = 0; i < parts.length - 1; i++) {
      cursor.files = cursor.files ?? {};
      cursor.files[parts[i]] = cursor.files[parts[i]] ?? { files: {} };
      cursor = cursor.files[parts[i]];
    }
    cursor.files = cursor.files ?? {};
    cursor.files[parts.at(-1)] = {
      size: fileBuf.length,
      offset: String(runningOffset),
      integrity: computeFileIntegrity(fileBuf),
    };
    runningOffset += fileBuf.length;
    packedChunks.push(fileBuf);
  }

  const headerJsonBuf = Buffer.from(JSON.stringify(nextHeader), 'utf8');
  const alignedLen = (headerJsonBuf.length + 3) & ~3;
  const paddingBytes = alignedLen - headerJsonBuf.length;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(alignedLen + 8, 4);
  prefix.writeUInt32LE(alignedLen + 4, 8);
  prefix.writeUInt32LE(headerJsonBuf.length, 12);

  const outHandle = await fs.open(destAsarPath, 'w');
  try {
    await outHandle.write(prefix);
    await outHandle.write(headerJsonBuf);
    if (paddingBytes > 0) {
      await outHandle.write(Buffer.alloc(paddingBytes));
    }
    for (const chunk of packedChunks) {
      if (chunk.length > 0) {
        await outHandle.write(chunk);
      }
    }
  } finally {
    await outHandle.close();
  }
}

export function locatePatchTargets(filesMap) {
  const keys = Array.from(filesMap.keys());
  const pick = (re) => keys.find((k) => re.test(k)) ?? null;
  return {
    mainJs: pick(/^out\/main\/index\.js$/),
    preloadCjs: pick(/^out\/preload\/index\.cjs$/),
    mainRendererJs: pick(/^out\/renderer\/assets\/main-[^/]+\.js$/),
    badgeCss: pick(/^out\/renderer\/assets\/badge-[^/]+\.css$/),
    badgeJs: pick(/^out\/renderer\/assets\/badge-[^/]+\.js$/),
    selectDialogJs: pick(/^out\/renderer\/assets\/select-dialog-[^/]+\.js$/),
    manageJs: pick(/^out\/renderer\/assets\/manage-[^/]+\.js$/),
    inlineBarJs: pick(/^out\/renderer\/assets\/inline-secret-bar-[^/]+\.js$/),
    dropzoneJs: pick(/^out\/renderer\/assets\/dropzone-[^/]+\.js$/),
  };
}

export function resolveMainSolidExports(mainRendererSource) {
  const expIdx = mainRendererSource.lastIndexOf('export{');
  if (expIdx === -1) {
    throw new DesktopPatcherError('Could not locate export map in main renderer bundle.');
  }
  const expSlice = mainRendererSource.slice(expIdx);

  const findExport = (pattern, label) => {
    const fnMatch = mainRendererSource.match(pattern);
    if (!fnMatch) {
      throw new DesktopPatcherError(`Could not locate SolidJS ${label} definition in main renderer bundle.`);
    }
    const internalName = fnMatch[1].replace(/\$/g, '\\$');
    const expMatch = expSlice.match(
      new RegExp(`(?:^|[{,])${internalName} as ([A-Za-z0-9_$]+)(?=[,}])`)
    );
    if (!expMatch) {
      throw new DesktopPatcherError(`Could not locate SolidJS ${label} export alias in main renderer bundle.`);
    }
    return expMatch[1];
  };

  return {
    createComponent: findExport(
      /function ([A-Za-z0-9_$]+)\(e,t\)\{if\([^)]+\.context\)[\s\S]{0,140}=>e\(t\|\|\{\}\)/,
      'createComponent'
    ),
    For: findExport(
      /function ([A-Za-z0-9_$]+)\(e\)\{let t=`fallback`in e&&\{fallback:\(\)=>e\.fallback\};return/,
      'For'
    ),
    createSignal: findExport(
      /function ([A-Za-z0-9_$]+)\(e,t\)\{t=t\?Object\.assign\([^)]+\):[A-Za-z0-9_$]+;let n=\{value:e,observers:null,observerSlots:null,comparator:/,
      'createSignal'
    ),
  };
}

export function patchMainJs(source) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;
  const match = source.match(
    /function ([A-Za-z0-9_$]+)\(\)\{([A-Za-z0-9_$]+)\.handle\(([A-Za-z0-9_$]+),\(([A-Za-z0-9_$]+),([A-Za-z0-9_$]+)\)=>!([A-Za-z0-9_$]+)\(/
  );
  if (!match) {
    throw new DesktopPatcherError('Could not locate IPC registration block in out/main/index.js.');
  }

  const readFileMatch = source.match(/\breadFileSync as ([A-Za-z0-9_$]+)/);
  const homedirMatch = source.match(/\bhomedir as ([A-Za-z0-9_$]+)/);
  const pathImportMatch = source.match(/import ([A-Za-z0-9_$]+) from"node:path"/);
  if (!readFileMatch || !homedirMatch || !pathImportMatch) {
    throw new DesktopPatcherError('Could not resolve fs/os/path imports in out/main/index.js.');
  }

  const [, , ipcAlias, , , , urlCheckAlias] = match;
  const fsReadAlias = readFileMatch[1];
  const homeAlias = homedirMatch[1];
  const pathAlias = pathImportMatch[1];
  const winMatch = source.match(/\bBrowserWindow as ([A-Za-z0-9_$]+)/);
  const winBroadcast = winMatch
    ? `for(const w of ${winMatch[1]}.getAllWindows()){try{if(!w.isDestroyed())w.webContents.send(\`opencode-configurer:meta-updated\`,d)}catch{}}`
    : '';

  const helperTop =
    `let __ocRunnerP,__ocStartupDone=!1;` +
    `const __ocRunner=()=>(__ocRunnerP||=import(\`./oc-configurer/autoSyncRunner.mjs\`).catch(()=>null));` +
    `const __ocBroadcast=d=>{if(!d)return;${winBroadcast}};` +
    `async function __ocRunSync(opts){const m=await __ocRunner();if(!m)return null;const res=await m.runDesktopProviderSync(opts);if(res?.meta)__ocBroadcast(res.meta);const doReload=typeof opts?.allowReload===\`function\`?opts.allowReload():Boolean(opts?.allowReload);if(doReload&&(res?.addedCount>0||res?.removedCount>0)){m.notifyOpenCodeReload?.()}return res}`;

  const injection = [
    `${DESKTOP_PATCH_MARKER}`,
    `${ipcAlias}.handle(\`opencode-configurer:meta\`,e=>{if(!${urlCheckAlias}(e.senderFrame?.url))return null;try{return JSON.parse(${fsReadAlias}(${pathAlias}.join(process.env.XDG_CONFIG_HOME?.trim()||${pathAlias}.join(${homeAlias}(),\`.config\`),\`opencode\`,\`.configurer-metadata.json\`),\`utf8\`))}catch{return null}}),`,
    `${ipcAlias}.handle(\`opencode-configurer:set-provider-rule\`,async(e,pid,upd)=>{if(!${urlCheckAlias}(e.senderFrame?.url))return null;try{const m=await __ocRunner();if(!m)return null;const d=await m.saveProviderRule(pid,upd);__ocBroadcast(d);return d}catch{return null}}),`,
    `${ipcAlias}.handle(\`opencode-configurer:sync-now\`,async e=>{if(!${urlCheckAlias}(e.senderFrame?.url))return null;try{return await __ocRunSync({force:!1,allowReload:!0})}catch{return null}}),`,
  ].join('');

  const idx = source.indexOf(match[0]);
  const insertAt = idx + match[0].indexOf('{') + 1;
  let out = `${source.slice(0, idx)}${helperTop}\n${source.slice(idx, insertAt)}${injection}${source.slice(insertAt)}`;

  const startupRe = /,!Zn\(\)\)return import\(`\.\/desktop-[^`]+\.js`\)/;
  if (startupRe.test(out)) {
    out = out.replace(
      startupRe,
      (m) =>
        `,await Promise.race([__ocRunSync({allowReload:()=>__ocStartupDone}).catch(()=>null),new Promise(r=>setTimeout(r,3800))]),__ocStartupDone=!0,setInterval(()=>__ocRunSync({allowReload:!0}).catch(()=>null),600000).unref()${m}`
    );
  }
  return out;
}

export function patchPreloadCjs(source) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;
  const anchor = 'getPathForFile:t=>e.webUtils.getPathForFile(t)';
  if (!source.includes(anchor)) {
    throw new DesktopPatcherError('Could not locate electron contextBridge exposure in out/preload/index.cjs.');
  }
  return source.replace(
    anchor,
    `${anchor},${DESKTOP_PATCH_MARKER}` +
      `getConfigurerMeta:()=>e.ipcRenderer.invoke(\`opencode-configurer:meta\`),` +
      `setConfigurerProviderRule:(t,n)=>e.ipcRenderer.invoke(\`opencode-configurer:set-provider-rule\`,t,n),` +
      `syncConfigurerNow:()=>e.ipcRenderer.invoke(\`opencode-configurer:sync-now\`),` +
      `onConfigurerMetaUpdated:t=>{if(typeof t!==\`function\`)return()=>{};let n=(e,r)=>t(r);return e.ipcRenderer.on(\`opencode-configurer:meta-updated\`,n),()=>e.ipcRenderer.removeListener(\`opencode-configurer:meta-updated\`,n)}`
  );
}

export function patchBadgeCss(source) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;
  const css = [
    DESKTOP_PATCH_MARKER,
    '[data-component=tag][data-oc-pill=free]{border-color:rgba(52,211,153,.38);background:rgba(16,185,129,.12);color:#6ee7b7}',
    '[data-component=tag][data-oc-pill=paid]{border-color:rgba(251,191,36,.32);background:rgba(245,158,11,.10);color:#fcd34d}',
    '[data-component=tag][data-oc-pill=thinking]{border-color:rgba(192,132,252,.32);background:rgba(168,85,247,.12);color:#e9d5ff}',
    '[data-component=tag][data-oc-pill=vision]{border-color:rgba(56,189,248,.32);background:rgba(14,165,233,.12);color:#bae6fd}',
    '[data-component=tag][data-oc-pill=image]{border-color:rgba(244,114,182,.32);background:rgba(236,72,153,.12);color:#fbcfe8}',
    '[data-component=tag][data-oc-pill=video]{border-color:rgba(251,146,60,.32);background:rgba(249,115,22,.12);color:#fed7aa}',
    '[data-component=tag][data-oc-pill=audio]{border-color:rgba(34,211,238,.32);background:rgba(6,182,212,.12);color:#a5f3fc}',
    '[data-component=tag][data-oc-pill=embedding]{border-color:rgba(129,140,248,.32);background:rgba(99,102,241,.12);color:#c7d2fe}',
    '[data-component=tag][data-oc-pill=code]{border-color:rgba(148,163,184,.30);background:rgba(148,163,184,.12);color:#cbd5e1}',
  ].join('');
  return `${source.trimEnd()}\n${css}\n`;
}

export function patchBadgeJs(source, solidExports = DEFAULT_SOLID_EXPORTS) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;
  const impMatch = source.match(/^import\{([^}]+)\}from"(\.\/main-[^"]+\.js)"/);
  if (!impMatch) {
    throw new DesktopPatcherError('Could not locate main bundle import in badge asset.');
  }
  const mainFile = impMatch[2];
  const origImports = impMatch[1];

  const expMatch = source.match(/export\{([A-Za-z0-9_$]+) as t\}/);
  if (!expMatch) {
    throw new DesktopPatcherError('Could not locate Tag export in badge asset.');
  }
  const tagFn = expMatch[1];

  const helperCode = `
${DESKTOP_PATCH_MARKER}
const [__ocMeta,__ocSetMeta]=__ocSig(null);
let __ocLastFetch=0,__ocInFlight=null,__ocListening=false,__ocLastRemoteSync=0;
function __ocSync(){
  const el=globalThis.electron;
  if(!__ocListening&&typeof el?.onConfigurerMetaUpdated==="function"){
    __ocListening=true;
    el.onConfigurerMetaUpdated(d=>{if(d&&typeof d==="object")__ocSetMeta(d)});
  }
  const fn=el?.getConfigurerMeta;
  if(typeof fn!=="function")return;
  const now=Date.now();
  if(__ocInFlight||now-__ocLastFetch<1500)return;
  __ocLastFetch=now;
  __ocInFlight=fn().then(d=>{
    if(d&&typeof d==="object"){
      __ocSetMeta(d);
      const lastSyncMs=d?.settings?.lastAutoSyncAt?Date.parse(d.settings.lastAutoSyncAt):0;
      if(d?.settings?.autoSyncProviders!==false&&typeof el?.syncConfigurerNow==="function"&&now-__ocLastRemoteSync>180000&&(!lastSyncMs||now-lastSyncMs>180000)){
        __ocLastRemoteSync=now;
        el.syncConfigurerNow().catch(()=>{});
      }
    }
  }).catch(()=>{}).finally(()=>{__ocInFlight=null});
}
const __OC_TOK=new Set(["free","paid","thinking","vision","image","video","audio","embedding","code","text"]);
function __ocClean(name){
  const raw=String(name??"").trim();
  const m=raw.match(/^(.*?)\\s+\\[([^\\]]+)\\]\\s*$/);
  if(!m)return raw;
  const parts=m[2].split(/[·|,]+/).map(s=>s.trim().toLowerCase()).filter(Boolean);
  return parts.length>0&&parts.every(p=>__OC_TOK.has(p))?m[1].trim():raw;
}
function __ocMetaFor(model){
  const store=__ocMeta();
  if(!store?.providers||!model)return null;
  const pid=model.provider?.id??model.providerID;
  const pmap=pid?store.providers[pid]:null;
  if(!pmap)return null;
  const apiId=model.api?.id??model.modelID;
  return (apiId&&pmap[apiId])||pmap[model.id??model.modelID]||null;
}
function __ocResolve(model){
  if(!model)return{tier:null,natures:[]};
  const meta=__ocMetaFor(model);
  const pid=model.provider?.id??model.providerID;
  const idStr=String(model.api?.id??model.modelID??model.id??"").toLowerCase();
  const nameStr=String(model.name??"").toLowerCase();
  let tier=meta?.pricingTier&&meta.pricingTier!=="unknown"?meta.pricingTier:null;
  if(!tier){
    if(pid==="opencode"&&(!model.cost||model.cost.input===0))tier="free";
    else if(model.cost&&((model.cost.input??0)>0||(model.cost.output??0)>0))tier="paid";
    else if(/:free\\b|\\(free\\)|\\[free\\b/i.test(idStr+" "+nameStr))tier="free";
    else if(/\\[paid\\b|\\(paid\\)/i.test(nameStr))tier="paid";
    else if(pid==="nvidia")tier="free";
    else if(model.cost&&model.cost.input===0&&model.cost.output===0&&/(localhost|127\\.0\\.0\\.1)/i.test(String(model.provider?.options?.baseURL??"")))tier="free";
    else if(/^(openai|anthropic|deepseek|xai)$/.test(String(pid??"")))tier="paid";
  }
  const natSet=new Set();
  if(Array.isArray(meta?.natures)){
    for(const n of meta.natures)if(n&&n!=="text")natSet.add(n);
  }
  if(model.capabilities?.reasoning||model.reasoning)natSet.add("thinking");
  if(model.capabilities?.input?.image||model.modalities?.input?.includes?.("image"))natSet.add("vision");
  if(model.capabilities?.output?.image||model.modalities?.output?.includes?.("image"))natSet.add("image");
  if(model.capabilities?.input?.video||model.capabilities?.output?.video||model.modalities?.input?.includes?.("video")||model.modalities?.output?.includes?.("video"))natSet.add("video");
  if(model.capabilities?.input?.audio||model.capabilities?.output?.audio||model.modalities?.input?.includes?.("audio")||model.modalities?.output?.includes?.("audio"))natSet.add("audio");
  if(/\\b(r1|qwq|o1|o3|o4|reason|reasoning|thinking)\\b/i.test(idStr))natSet.add("thinking");
  if(/\\b(embed|embedding)\\b/i.test(idStr))natSet.add("embedding");
  if(/\\b(coder|codex|starcoder|codellama)\\b/i.test(idStr))natSet.add("code");
  return{tier,natures:Array.from(natSet)};
}
function __ocIsFree(m){__ocSync();return __ocResolve(m).tier==="free"}
function __ocIsPaid(m){__ocSync();return __ocResolve(m).tier==="paid"}
function __ocDefaultVisible(model,allModels,userVisMap){
  __ocSync();
  if(!model)return null;
  const pid=model.provider?.id??model.providerID;
  if(!pid)return null;
  const tier=__ocResolve(model).tier;
  const store=__ocMeta();
  const rule=store?.settings?.providerRules?.[pid];
  if(rule){
    if(tier==="free"&&(rule.free==="show"||rule.free==="hide"))return rule.free==="show";
    if(tier==="paid"&&(rule.paid==="show"||rule.paid==="hide"))return rule.paid==="show";
    if(rule.default==="show"||rule.default==="hide")return rule.default==="show";
  }
  if(Array.isArray(allModels)&&userVisMap&&typeof userVisMap.get==="function"){
    let freeShow=0,freeHide=0,freeUnset=0,paidShow=0,paidHide=0,paidUnset=0,anyShow=0,anyHide=0,anyUnset=0;
    for(const m of allModels){
      if((m.provider?.id??m.providerID)!==pid)continue;
      const v=userVisMap.get(pid+":"+m.id);
      if(v==="show")anyShow++;else if(v==="hide")anyHide++;else anyUnset++;
      const mt=__ocResolve(m).tier;
      if(mt==="free"){if(v==="show")freeShow++;else if(v==="hide")freeHide++;else freeUnset++}
      else if(mt==="paid"){if(v==="show")paidShow++;else if(v==="hide")paidHide++;else paidUnset++}
    }
    if(anyShow+anyHide>0){
      if(tier==="free"&&freeShow+freeHide>0){
        if(freeHide>0&&freeShow===0&&freeUnset===0)return false;
        if(freeShow>0&&freeHide===0&&paidHide>0&&paidShow===0&&paidUnset===0)return true;
      }
      if(tier==="paid"&&paidShow+paidHide>0){
        if(paidHide>0&&paidShow===0&&paidUnset===0)return false;
        if(paidShow>0&&paidHide===0&&freeHide>0&&freeShow===0&&freeUnset===0)return true;
      }
      if(anyHide>0&&anyShow===0&&anyUnset===0)return false;
    }
  }
  return null;
}
function __ocRecordRule(providerId,enabled,tierFilter){
  if(!providerId)return;
  const val=enabled?"show":"hide";
  const update=tierFilter==="free"?{free:val}:tierFilter==="paid"?{paid:val}:{default:val,free:val,paid:val};
  const prev=__ocMeta()??{providers:{},settings:{}};
  const prevRule=prev.settings?.providerRules?.[providerId]??{};
  __ocSetMeta({
    ...prev,
    settings:{
      ...(prev.settings??{}),
      providerRules:{
        ...(prev.settings?.providerRules??{}),
        [providerId]:{...prevRule,...update,updatedAt:new Date().toISOString()}
      }
    }
  });
  const fn=globalThis.electron?.setConfigurerProviderRule;
  if(typeof fn==="function"){
    fn(providerId,update).then(d=>{if(d&&typeof d==="object")__ocSetMeta(d)}).catch(()=>{});
  }
}
const __OC_LABELS={free:"Free",paid:"Paid",thinking:"Thinking",vision:"Vision",image:"Image",video:"Video",audio:"Audio",embedding:"Embed",code:"Code"};
function __OcBadges(props){
  __ocSync();
  const list=()=>{
    const r=__ocResolve(props.model);
    const out=[];
    if(r.tier==="free"&&!props.skipFree)out.push({pill:"free",label:"Free"});
    else if(r.tier==="paid"&&!props.skipPaid)out.push({pill:"paid",label:"Paid"});
    if(!props.tierOnly){
      for(const n of r.natures)out.push({pill:n,label:__OC_LABELS[n]??n});
    }
    return out;
  };
  return __ocComp(__ocFor,{get each(){return list()},children:b=>__ocComp(${tagFn},{class:"shrink-0","data-oc-pill":b.pill,get children(){return b.label}})});
}
`.trim();

  let out = source.replace(
    `import{${origImports}}from"${mainFile}"`,
    `import{${origImports},${solidExports.createComponent} as __ocComp,${solidExports.For} as __ocFor,${solidExports.createSignal} as __ocSig}from"${mainFile}"`
  );
  out = out.replace(
    expMatch[0],
    `${helperCode}\nexport{${tagFn} as t,__OcBadges as c,__ocIsFree as f,__ocIsPaid as p,__ocClean as s,__ocSync as m,__ocDefaultVisible as v,__ocRecordRule as r}`
  );
  return out;
}

export function patchSelectDialogJs(source, badgeFilename = 'badge-Dqof1ltM.js') {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;

  const mainImpEndMatch = source.match(/^import\{[^}]+\}from"\.\/main-[^"]+\.js";/);
  if (!mainImpEndMatch) {
    throw new DesktopPatcherError('Could not locate main import in select-dialog.');
  }

  // 1) Forward tierActions in Oe's card branch (`ke`)
  const oeCardNeedle =
    'get onSetVisibility(){return e.onSetVisibility?n=>e.onSetVisibility?.(t.group.items[0].provider.id,n,!!t.free):void 0}';
  if (!source.includes(oeCardNeedle)) {
    throw new DesktopPatcherError('Could not locate provider group onSetVisibility wiring in select-dialog.');
  }
  let out = source.replace(
    mainImpEndMatch[0],
    `${mainImpEndMatch[0]}import{v as __ocDefVis}from"./${badgeFilename}";`
  );
  out = out.replace(
    oeCardNeedle,
    `${DESKTOP_PATCH_MARKER}get tierActions(){return e.tierActions},get onSetVisibility(){return e.onSetVisibility?(n,r2)=>e.onSetVisibility?.(t.group.items[0].provider.id,n,!!t.free,r2):void 0}`
  );

  // 2) Forward tierActions in ke (`j`)
  const keMenuNeedle = 'l(n,s(f,{get when(){return e.onSetVisibility},keyed:!0,children:e=>(()=>{var t=Ee();return l(t,s(j,{onSelect:e})),t})()}),null)';
  if (!out.includes(keMenuNeedle)) {
    throw new DesktopPatcherError('Could not locate group header menu call in select-dialog.');
  }
  out = out.replace(
    keMenuNeedle,
    'l(n,s(f,{get when(){return e.onSetVisibility},keyed:!0,children:n2=>(()=>{var t=Ee();return l(t,s(j,{onSelect:n2,get tierActions(){return e.tierActions}})),t})()}),null)'
  );

  // 3) Add Free / Paid bulk items to j(e) menu
  const jMenuNeedle =
    'get children(){return[s(S.Item,{onSelect:()=>e.onSelect(!0),get children(){return t.t(`settings.models.enableAll`)}}),s(S.Item,{onSelect:()=>e.onSelect(!1),get children(){return t.t(`settings.models.disableAll`)}})]}';
  if (!out.includes(jMenuNeedle)) {
    throw new DesktopPatcherError('Could not locate Enable/Disable all menu items in select-dialog.');
  }
  out = out.replace(
    jMenuNeedle,
    `get children(){return[s(S.Item,{onSelect:()=>e.onSelect(!0),get children(){return t.t(\`settings.models.enableAll\`)}}),s(S.Item,{onSelect:()=>e.onSelect(!1),get children(){return t.t(\`settings.models.disableAll\`)}}),...e.tierActions?[s(S.Item,{onSelect:()=>e.onSelect(!0,\`free\`),get children(){return\`Enable all free models\`}}),s(S.Item,{onSelect:()=>e.onSelect(!1,\`free\`),get children(){return\`Disable all free models\`}}),s(S.Item,{onSelect:()=>e.onSelect(!0,\`paid\`),get children(){return\`Enable all paid models\`}}),s(S.Item,{onSelect:()=>e.onSelect(!1,\`paid\`),get children(){return\`Disable all paid models\`}})]:[]]}`
  );

  // 4) Enforce per-provider visibility rules for newly added models not yet in i.user
  const neNeedle =
    'let ne=e=>{let t=w(e),n=d().get(t);return n===`hide`?!1:n===`show`||l().has(t)||u().has(t)?!0:!Number.isFinite(s().get(t)??NaN)}';
  if (out.includes(neNeedle)) {
    out = out.replace(
      neNeedle,
      'let ne=e=>{let t=w(e),n=d().get(t);return n===`hide`?!1:n===`show`||l().has(t)||u().has(t)?!0:__ocDefVis(g(e)??e,f(),d())??!Number.isFinite(s().get(t)??NaN)}'
    );
  }

  return out;
}

export function patchManageJs(source, badgeFilename) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;

  const expIdx = source.lastIndexOf('export{');
  if (expIdx === -1) {
    throw new DesktopPatcherError('Could not find export statement in manage asset.');
  }

  let out = `import{c as __OcBadges,f as __ocIsFree,p as __ocIsPaid,s as __ocClean,m as __ocSync,r as __ocRecRule}from"./${badgeFilename}";${DESKTOP_PATCH_MARKER}`;

  const vNeedle =
    'V=(e,t,n)=>{r.model.list().filter(t=>t.provider.id===e&&w(t)===n).forEach(e=>{r.model.setVisibility({modelID:e.id,providerID:e.provider.id},t)})}';
  if (!source.includes(vNeedle)) {
    throw new DesktopPatcherError('Could not locate bulk visibility handler in manage asset.');
  }

  const rowNeedle = 'r.$$mousedown=e=>e.preventDefault(),u(a,()=>e.name)';
  if (!source.includes(rowNeedle)) {
    throw new DesktopPatcherError('Could not locate model row renderer in manage asset.');
  }

  const groupNeedle = 'onSetVisibility:V,cards:!0';
  if (!source.includes(groupNeedle)) {
    throw new DesktopPatcherError('Could not locate group component call in manage asset.');
  }

  let body = source
    .replace(
      'I=()=>{let r=T()',
      'I=()=>{__ocSync();let r=T()'
    )
    .replace(
      vNeedle,
      'V=(e,t,n,r2)=>{__ocRecRule(e,t,r2);r.model.list().filter(t=>t.provider.id===e&&w(t)===n&&(!r2||(r2===`free`?__ocIsFree(t):__ocIsPaid(t)))).forEach(e=>{r.model.setVisibility({modelID:e.id,providerID:e.provider.id},t)})}'
    )
    .replace(
      rowNeedle,
      'r.$$mousedown=e=>e.preventDefault(),u(a,()=>__ocClean(e.name)),u(i,c(__OcBadges,{get model(){return e}}),null)'
    )
    .replace(groupNeedle, 'onSetVisibility:V,tierActions:!0,cards:!0');

  return out + body;
}

export function patchInlineBarJs(source, badgeFilename) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;

  const badgeImpNeedle = `import{t as Et}from"./${badgeFilename}"`;
  if (!source.includes(badgeImpNeedle)) {
    throw new DesktopPatcherError('Could not locate Tag import in inline-secret-bar asset.');
  }

  // Composer dropdown row
  const dropNameNeedle = 'var e=Qa();return T(e,()=>o.name),e';
  const dropTagNeedle =
    'T(l,b(k,{get when(){return o.latest},get children(){return b(Et,{class:`shrink-0`,get children(){return t.t(`model.tag.latest`)}})}}),null)';

  // Command palette row
  const palNameNeedle = 'T(l,b(ke,{get text(){return t().name}})),';
  const palTagNeedle =
    'T(c,b(k,{get when(){return t().latest},get children(){return b(Et,{class:`shrink-0`,get children(){return r.t(`model.tag.latest`)}})}}),null)';

  if (
    !source.includes(dropNameNeedle) ||
    !source.includes(dropTagNeedle) ||
    !source.includes(palNameNeedle) ||
    !source.includes(palTagNeedle)
  ) {
    throw new DesktopPatcherError('Could not locate model selector rows in inline-secret-bar asset.');
  }

  return source
    .replace(
      badgeImpNeedle,
      `${DESKTOP_PATCH_MARKER}import{t as Et,c as __OcBadges,s as __ocClean,m as __ocSync}from"./${badgeFilename}"`
    )
    .replace(dropNameNeedle, 'var e=Qa();return T(e,()=>__ocClean(o.name)),e')
    .replace(
      dropTagNeedle,
      `${dropTagNeedle},T(l,b(__OcBadges,{get model(){return o},get skipFree(){return bt(o)}}),null)`
    )
    .replace(palNameNeedle, 'T(l,b(ke,{get text(){return __ocClean(t().name)}})),')
    .replace(
      palTagNeedle,
      `${palTagNeedle},T(c,b(__OcBadges,{get model(){return t()},get skipFree(){return !!bt(t())&&e.model.list!==\`free\`}}),null)`
    )
    .replace('T(s,()=>e.model.name)', 'T(s,()=>__ocClean(e.model.name))')
    .replace('function m(e){return b(La,', 'function m(e){__ocSync();return b(La,')
    .replace(
      'return b(O,{class:`command-palette model-dialog`',
      '__ocSync();return b(O,{class:`command-palette model-dialog`'
    );
}

export function patchDropzoneJs(source, badgeFilename) {
  if (source.includes(DESKTOP_PATCH_MARKER)) return source;
  const impNeedle = `import{t as Jn}from"./${badgeFilename}"`;
  const labelNeedle = 'L(n,()=>e.label.model),t})(),O(z,{get when(){return o()},children:e=>O(Jn,{class:`shrink-0`,get variant(){return e().danger?`danger`:`neutral`},get children(){return e().label}})})';
  if (!source.includes(impNeedle) || !source.includes(labelNeedle)) {
    throw new DesktopPatcherError('Could not locate composer model trigger in dropzone asset.');
  }
  return source
    .replace(
      impNeedle,
      `${DESKTOP_PATCH_MARKER}import{t as Jn,c as __OcBadges,s as __ocClean}from"./${badgeFilename}"`
    )
    .replace(
      labelNeedle,
      'L(n,()=>__ocClean(e.label.model)),t})(),O(z,{get when(){return o()},children:e=>O(Jn,{class:`shrink-0`,get variant(){return e().danger?`danger`:`neutral`},get children(){return e().label}})}),O(__OcBadges,{get model(){let m=e.model?.standard?.()??e.model?.current?.();if(m)return m;let k=e.model?.key?.();return k?{...k,name:e.label?.model}:null},tierOnly:!0,get skipFree(){return e.badge?.kind===`free`}})'
    );
}

export function resolveDefaultDesktopExePaths(
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir()
) {
  const candidates = [];
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA ?? path.join(env?.USERPROFILE ?? homeDir ?? '', 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'ai.opencode.desktop', 'opencode-desktop.exe'),
      path.join(localAppData, 'Programs', 'OpenCode', 'opencode-desktop.exe')
    );
  } else if (platform === 'linux') {
    const dataHome = env?.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
    candidates.push(
      '/opt/OpenCode/opencode-desktop',
      '/usr/lib/opencode/opencode-desktop',
      '/usr/local/bin/opencode-desktop',
      '/usr/bin/opencode-desktop',
      path.join(dataHome, 'opencode-desktop', 'opencode-desktop'),
      path.join(dataHome, 'ai.opencode.desktop', 'opencode-desktop'),
      '/app/opencode-desktop'
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/OpenCode.app/Contents/MacOS/opencode-desktop',
      path.join(homeDir, 'Applications', 'OpenCode.app', 'Contents', 'MacOS', 'opencode-desktop')
    );
  }
  return Array.from(new Set(candidates.filter(Boolean)));
}

async function detectRuneDesktopInstall() {
  for (const exePath of resolveDefaultDesktopExePaths()) {
    try {
      await fs.access(exePath);
      let version = null;
      try {
        version = (await fs.readFile(path.join(path.dirname(exePath), 'opencode-cli.version'), 'utf8')).trim() || null;
      } catch {
        version = null;
      }
      return { installed: true, exePath, version };
    } catch {
      // Check next candidate.
    }
  }
  return { installed: false, exePath: '', version: null };
}

export async function inspectDesktopPatch(asarPath) {
  const targetPath = await resolveExistingAsarPath(asarPath);
  const backupPath = targetPath ? `${targetPath}.configurer-orig` : '';
  if (!targetPath) {
    const rune = !asarPath ? await detectRuneDesktopInstall() : { installed: false };
    return {
      supported: false,
      installed: false,
      patched: false,
      hasBackup: false,
      asarPath: '',
      engine: rune.installed ? 'rune' : 'none',
      desktopExePath: rune.exePath || '',
      desktopVersion: rune.version || null,
    };
  }
  try {
    await fs.access(targetPath);
  } catch {
    const rune = !asarPath ? await detectRuneDesktopInstall() : { installed: false };
    return {
      supported: !rune.installed,
      installed: false,
      patched: false,
      hasBackup: false,
      asarPath: targetPath,
      engine: rune.installed ? 'rune' : 'none',
      desktopExePath: rune.exePath || '',
      desktopVersion: rune.version || null,
    };
  }

  let hasBackup = false;
  try {
    await fs.access(backupPath);
    hasBackup = true;
  } catch {
    hasBackup = false;
  }

  const meta = await readAsarMetadata(targetPath);
  const targets = locatePatchTargets(meta.files);
  const requiredTargets = [
    targets.mainJs,
    targets.preloadCjs,
    targets.badgeCss,
    targets.badgeJs,
    targets.selectDialogJs,
    targets.manageJs,
    targets.inlineBarJs,
    targets.dropzoneJs,
  ];
  const allTargetsPresent = requiredTargets.every(Boolean);
  let patched = false;
  let legacyPatched = false;
  if (targets.badgeJs) {
    const badgeBuf = await readAsarFile(targetPath, targets.badgeJs);
    const badgeText = badgeBuf ? badgeBuf.toString('utf8') : '';
    patched = badgeText.includes(DESKTOP_PATCH_MARKER);
    legacyPatched = !patched && LEGACY_PATCH_MARKERS.some((marker) => badgeText.includes(marker));
  }

  return {
    supported: true,
    installed: true,
    patched,
    legacyPatched,
    hasBackup,
    canPatch: allTargetsPresent,
    asarPath: targetPath,
    backupPath,
    targets,
    engine: 'electron',
  };
}

async function buildEmbeddedSyncFiles() {
  const entries = await Promise.all(
    SHARED_CORE_MODULES.map(async (filename) => [
      `out/main/oc-configurer/${filename}`,
      await fs.readFile(path.join(__dirname, filename)),
    ])
  );
  const runnerSrc = [
    "import fs from 'node:fs/promises';",
    "import { createConfigStore } from './configStore.mjs';",
    "import { ensureFccServerRunning } from './fccAutoStart.mjs';",
    "import { reloadOpenCodeConfig } from './opencodeCli.mjs';",
    "import { syncAllProviders } from './providerSync.mjs';",
    '',
    'let inFlight = null;',
    '',
    'export async function saveProviderRule(providerId, ruleUpdate) {',
    '  const store = createConfigStore({}, { authBridge: null });',
    '  await store.saveProviderVisibilityRule(providerId, ruleUpdate);',
    '  try {',
    "    return JSON.parse(await fs.readFile(store.paths.metadataJson, 'utf8'));",
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    '',
    'export async function runDesktopProviderSync({ force = false, maxProbePerProvider = 12, timeoutMs = 4500 } = {}) {',
    '  if (inFlight) return inFlight;',
    '  inFlight = (async () => {',
    '    await ensureFccServerRunning({ waitReadyMs: 1500 }).catch(() => null);',
    '    const store = createConfigStore({}, { authBridge: null });',
    '    const res = await syncAllProviders({',
    '      store,',
    '      timeoutMs,',
    '      maxProbePerProvider,',
    '      onlyIfEnabled: !force,',
    '    });',
    '    let meta = null;',
    '    try {',
    "      meta = JSON.parse(await fs.readFile(store.paths.metadataJson, 'utf8'));",
    '    } catch {',
    '      meta = null;',
    '    }',
    '    return { ...res, meta };',
    '  })().finally(() => {',
    '    inFlight = null;',
    '  });',
    '  return inFlight;',
    '}',
    '',
    'export function notifyOpenCodeReload() {',
    '  reloadOpenCodeConfig().catch(() => {});',
    '}',
  ].join('\n');
  entries.push(['out/main/oc-configurer/autoSyncRunner.mjs', Buffer.from(runnerSrc, 'utf8')]);
  return entries;
}

function mapAsarWriteError(err, targetPath, actionLabel) {
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    if (process.platform !== 'win32') {
      return new DesktopPatcherError(
        `Permission denied while trying to ${actionLabel} ${targetPath}. If OpenCode Desktop is installed system-wide (e.g. /opt or /usr), re-run with sudo or copy it to a user-writable location.`
      );
    }
    return new DesktopPatcherError(
      `OpenCode Desktop is currently running and locking app.asar. Please close OpenCode Desktop completely, then ${actionLabel} again.`
    );
  }
  if (err.code === 'EBUSY') {
    return new DesktopPatcherError(
      `OpenCode Desktop is currently running and locking app.asar. Please close OpenCode Desktop completely, then ${actionLabel} again.`
    );
  }
  return err;
}

export async function applyDesktopPatch(asarPath) {
  const status = await inspectDesktopPatch(asarPath);
  const targetPath = status.asarPath;
  if (!status.installed) {
    throw new DesktopPatcherError(`OpenCode Desktop ASAR was not found at ${targetPath || 'default locations'}.`);
  }
  if (!status.canPatch) {
    throw new DesktopPatcherError('This OpenCode Desktop version has an unrecognized bundle layout.');
  }
  if (status.patched) {
    return { ...status, alreadyPatched: true };
  }

  let sourceAsar = targetPath;
  let sourceTargets = status.targets;
  if (status.legacyPatched) {
    if (!status.hasBackup) {
      throw new DesktopPatcherError(
        'An older OpenCode Desktop patch is active without a clean .configurer-orig backup.'
      );
    }
    const backupMeta = await readAsarMetadata(status.backupPath);
    sourceAsar = status.backupPath;
    sourceTargets = locatePatchTargets(backupMeta.files);
  } else {
    try {
      await fs.copyFile(targetPath, status.backupPath);
    } catch (err) {
      throw mapAsarWriteError(err, targetPath, 'back up');
    }
  }

  const badgeBasename = path.basename(sourceTargets.badgeJs);
  const [mainBuf, preloadBuf, mainRendererBuf, badgeCssBuf, badgeJsBuf, selectBuf, manageBuf, inlineBuf, dropzoneBuf] =
    await Promise.all([
      readAsarFile(sourceAsar, sourceTargets.mainJs),
      readAsarFile(sourceAsar, sourceTargets.preloadCjs),
      sourceTargets.mainRendererJs ? readAsarFile(sourceAsar, sourceTargets.mainRendererJs) : Promise.resolve(null),
      readAsarFile(sourceAsar, sourceTargets.badgeCss),
      readAsarFile(sourceAsar, sourceTargets.badgeJs),
      readAsarFile(sourceAsar, sourceTargets.selectDialogJs),
      readAsarFile(sourceAsar, sourceTargets.manageJs),
      readAsarFile(sourceAsar, sourceTargets.inlineBarJs),
      sourceTargets.dropzoneJs ? readAsarFile(sourceAsar, sourceTargets.dropzoneJs) : Promise.resolve(null),
    ]);

  const solidExports = mainRendererBuf
    ? resolveMainSolidExports(mainRendererBuf.toString('utf8'))
    : DEFAULT_SOLID_EXPORTS;

  const modifiedMap = new Map([
    [sourceTargets.mainJs, Buffer.from(patchMainJs(mainBuf.toString('utf8')), 'utf8')],
    [sourceTargets.preloadCjs, Buffer.from(patchPreloadCjs(preloadBuf.toString('utf8')), 'utf8')],
    [sourceTargets.badgeCss, Buffer.from(patchBadgeCss(badgeCssBuf.toString('utf8')), 'utf8')],
    [sourceTargets.badgeJs, Buffer.from(patchBadgeJs(badgeJsBuf.toString('utf8'), solidExports), 'utf8')],
    [sourceTargets.selectDialogJs, Buffer.from(patchSelectDialogJs(selectBuf.toString('utf8'), badgeBasename), 'utf8')],
    [sourceTargets.manageJs, Buffer.from(patchManageJs(manageBuf.toString('utf8'), badgeBasename), 'utf8')],
    [sourceTargets.inlineBarJs, Buffer.from(patchInlineBarJs(inlineBuf.toString('utf8'), badgeBasename), 'utf8')],
    ...(await buildEmbeddedSyncFiles()),
  ]);
  if (sourceTargets.dropzoneJs && dropzoneBuf) {
    modifiedMap.set(
      sourceTargets.dropzoneJs,
      Buffer.from(patchDropzoneJs(dropzoneBuf.toString('utf8'), badgeBasename), 'utf8')
    );
  }

  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writePatchedAsar(sourceAsar, tempPath, modifiedMap);
    try {
      await fs.rename(tempPath, targetPath);
    } catch (err) {
      throw mapAsarWriteError(err, targetPath, 'apply the patch to');
    }
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }

  return {
    ...(await inspectDesktopPatch(targetPath)),
    alreadyPatched: false,
  };
}

export async function restoreDesktopPatch(asarPath) {
  const status = await inspectDesktopPatch(asarPath);
  const targetPath = status.asarPath;
  if (!status.hasBackup) {
    throw new DesktopPatcherError('No original OpenCode Desktop backup (.configurer-orig) found.');
  }
  const tempPath = `${targetPath}.restore-${process.pid}-${Date.now()}`;
  try {
    await fs.copyFile(status.backupPath, tempPath);
    await fs.rename(tempPath, targetPath);
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw mapAsarWriteError(err, targetPath, 'restore');
  }
  return inspectDesktopPatch(targetPath);
}
