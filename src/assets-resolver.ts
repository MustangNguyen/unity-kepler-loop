import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, dirname } from 'node:path';
import { inflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

export const RESOLVER_THRESHOLD = 0.9995;
/** Version 1 stored path hashes as GUIDs and never decoded PNG pixels. */
const INDEX_VERSION = 2;
export type AssetKind = 'image' | 'svg' | 'font' | 'binary';
export type AssetSource = 'existing_project' | 'figma_import' | 'adopted';
export interface AssetRecord { asset_path:string; guid?:string; kind:AssetKind; format:string; byte_sha256:string; normalized_sha256:string; normalized_size?:number; byte_size:number; width?:number; height?:number; channels?:number; has_alpha?:boolean; pixel_count?:number; source:AssetSource; status:'verified'; indexed_at:string; mtime_ns?:number; candidate_key?:string; }
export interface AssetIndex { schema_version:2; project_id:string; generated_at:string; assets:AssetRecord[]; secondary_index?:Record<string,string[]>; }
export interface ResolveInput { bytes:Buffer; fileName?:string; figma_node_id?:string; }
export interface ResolveCandidate { path:string; guid?:string; similarity:number; method:string; }
export interface ResolveResult { status:'MATCH'|'NOT_FOUND'|'AMBIGUOUS'|'ERROR'; figma_node_id?:string; selected_asset?:{path:string;guid?:string}; candidates:ResolveCandidate[]; threshold:number; elapsed_ms:number; error?:string; }

type Pixel = { data:Buffer; width:number; height:number; channels:4; format:string };
const sha = (b:Buffer) => createHash('sha256').update(b).digest('hex');
const now = () => new Date().toISOString();
const extFormat = (name:string) => extname(name).toLowerCase().replace(/^\./,'') || 'bin';
const imageExt = new Set(['png','jpg','jpeg','webp','bmp','gif']);
const fontExt = new Set(['ttf','otf','woff','woff2']);
const isScreenshot = (p:string) => /(^|[/\\])(screenshots?|captures?|frames?)([/\\]|$)/i.test(p) || /(?:^|[_-])(screenshot|frame)(?:[_-]|\.|$)/i.test(basename(p));

function paeth(a:number,b:number,c:number){const q=a+b-c, pa=Math.abs(q-a),pb=Math.abs(q-b),pc=Math.abs(q-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a','hex');
function decodePng(buf:Buffer):Pixel|undefined {
 if(!buf.subarray(0,8).equals(PNG_SIGNATURE)) return;
 let pos=8,w=0,h=0,depth=0,color=0,interlace=0,palette:Buffer|undefined,trans:Buffer|undefined; const chunks:Buffer[]=[];
 while(pos+8<=buf.length){const n=buf.readUInt32BE(pos); const type=buf.toString('ascii',pos+4,pos+8); const d=buf.subarray(pos+8,pos+8+n); pos+=12+n; if(type==='IHDR'){w=d.readUInt32BE(0);h=d.readUInt32BE(4);depth=d[8];color=d[9];interlace=d[12];} else if(type==='IDAT') chunks.push(d); else if(type==='PLTE') palette=d; else if(type==='tRNS') trans=d; else if(type==='IEND') break;}
 if(!w||!h||depth!==8||interlace!==0) return; const bpp=color===6?4:color===2?3:color===4?2:color===0?1:1; const raw=inflateSync(Buffer.concat(chunks)); const stride=w*bpp; if(raw.length<h*(stride+1)) return; let off=0; const scan=Buffer.alloc(h*stride);
 for(let y=0;y<h;y++){const f=raw[off++];const row=raw.subarray(off,off+stride);off+=stride;const out=scan.subarray(y*stride,(y+1)*stride), prev=y?scan.subarray((y-1)*stride,y*stride):undefined; for(let x=0;x<stride;x++){const a=x>=bpp?out[x-bpp]:0,b=prev?prev[x]:0,c=prev&&x>=bpp?prev[x-bpp]:0;let v=row[x];if(f===1)v=(v+a)&255;else if(f===2)v=(v+b)&255;else if(f===3)v=(v+Math.floor((a+b)/2))&255;else if(f===4)v=(v+paeth(a,b,c))&255;out[x]=v;}}
 const rgba=Buffer.alloc(w*h*4); for(let i=0;i<w*h;i++){let r=0,g=0,b=0,a=255;if(color===6){r=scan[i*4];g=scan[i*4+1];b=scan[i*4+2];a=scan[i*4+3];}else if(color===2){r=scan[i*3];g=scan[i*3+1];b=scan[i*3+2]; if(trans&&trans.length>=6&&r===trans.readUInt16BE(0)&&g===trans.readUInt16BE(2)&&b===trans.readUInt16BE(4))a=0;}else if(color===3){const ix=scan[i];if(!palette||ix*3+2>=palette.length) return; r=palette[ix*3];g=palette[ix*3+1];b=palette[ix*3+2];a=trans&&ix<trans.length?trans[ix]:255;}else if(color===0){r=g=b=scan[i];if(trans&&trans.length>=2&&r===trans.readUInt16BE(0))a=0;}else if(color===4){r=g=b=scan[i*2];a=scan[i*2+1];}rgba.set([r,g,b,a],i*4);} return {data:rgba,width:w,height:h,channels:4,format:'png'};
}
function decodeBmp(buf:Buffer):Pixel|undefined {if(buf.toString('ascii',0,2)!=='BM'||buf.length<54)return;const off=buf.readUInt32LE(10),w=buf.readInt32LE(18),hh=buf.readInt32LE(22),bits=buf.readUInt16LE(28),comp=buf.readUInt32LE(30);if(bits!==24&&bits!==32||comp!==0||w<=0||hh===0)return;const h=Math.abs(hh),row=Math.ceil(w*bits/8/4)*4,rgba=Buffer.alloc(w*h*4),bottom=hh>0;for(let y=0;y<h;y++){const sy=bottom?h-1-y:y;for(let x=0;x<w;x++){const p=off+sy*row+x*(bits/8),o=(y*w+x)*4;rgba[o]=buf[p+2];rgba[o+1]=buf[p+1];rgba[o+2]=buf[p];rgba[o+3]=bits===32?buf[p+3]:255;}}return {data:rgba,width:w,height:h,channels:4,format:'bmp'};}
function canonicalSvg(buf:Buffer){let s=buf.toString('utf8').replace(/<!--[\s\S]*?-->/g,'').replace(/\s+/g,' ').trim();s=s.replace(/<([\w:-]+)([^>]*)>/g,(_,tag,attrs)=>{const a:[string,string][]=[];attrs.replace(/([:\w-]+)\s*=\s*(["'])(.*?)\2/g,(_:string,k:string,_q:string,v:string)=>{a.push([k,v.trim()]);return '';});a.sort((x,y)=>x[0].localeCompare(y[0]));return `<${tag}${a.length?' '+a.map(x=>`${x[0]}="${x[1]}"`).join(' '):''}>`;});return Buffer.from(s);}
function externalDimensions(buf:Buffer,e:string):[number,number]|undefined {try {if(e==='gif'&&buf.toString('ascii',0,3)==='GIF')return [buf.readUInt16LE(6),buf.readUInt16LE(8)];if((e==='jpg'||e==='jpeg')&&buf[0]===0xff&&buf[1]===0xd8){let i=2;while(i+9<buf.length){if(buf[i]!==0xff){i++;continue;}const m=buf[i+1];const n=buf.readUInt16BE(i+2);if(m>=0xc0&&m<=0xc3)return [buf.readUInt16BE(i+7),buf.readUInt16BE(i+5)];i+=2+n;}}if(e==='webp'&&buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WEBP'){if(buf.toString('ascii',12,16)==='VP8X')return [1+(buf[24]|buf[25]<<8|buf[26]<<16),1+(buf[27]|buf[28]<<8|buf[29]<<16)];}}catch{}return;}
function decodeAsset(buf:Buffer,name:string):Pixel|undefined {const e=extFormat(name); try {if(e==='png')return decodePng(buf);if(e==='bmp')return decodeBmp(buf);if(['gif','jpg','jpeg','webp'].includes(e)){const d=externalDimensions(buf,e);if(!d)return;const temp=resolve(tmpdir(),`kepler-loop-${sha(buf)}.${e}`);writeFileSync(temp,buf);try{const raw=execFileSync('ffmpeg',['-v','error','-i',temp,'-f','rawvideo','-pix_fmt','rgba','pipe:1'],{maxBuffer:Math.max(1024,d[0]*d[1]*4+1024)});if(raw.length>=d[0]*d[1]*4)return {data:raw.subarray(0,d[0]*d[1]*4),width:d[0],height:d[1],channels:4,format:e};}finally{try{unlinkSync(temp);}catch{}}}}catch{return;}return;}
function normalized(buf:Buffer,name:string){const e=extFormat(name);if(e==='svg'){const c=canonicalSvg(buf);return {hash:sha(c),size:c.length};}const p=decodeAsset(buf,name);if(p)return {hash:sha(p.data),size:p.data.length,pixel:p};return {hash:sha(buf),size:buf.length};}
function candidateKey(r:{kind:AssetKind;format:string;width?:number;height?:number;channels?:number;has_alpha?:boolean;normalized_size?:number;byte_size:number}){return [r.kind,r.format,r.width??'',r.height??'',r.channels??'',r.has_alpha??'',r.normalized_size??r.byte_size].join('|');}
/** Unity owns the GUID, so an asset it has not imported yet has none. */
function guidFor(file:string){const meta=file+'.meta';return existsSync(meta)?readFileSync(meta,'utf8').match(/^guid:\s*([a-f0-9]{32})\s*$/im)?.[1].toLowerCase():undefined;}
function scanFiles(root:string):string[]{const out:string[]=[];if(!existsSync(root))return out;for(const ent of readdirSync(root,{withFileTypes:true})){const p=resolve(root,ent.name);if(ent.isDirectory())out.push(...scanFiles(p));else out.push(p);}return out;}
export function projectIdFor(root:string,remote?:string){let origin=remote??'';if(!origin){try{origin=execFileSync('git',['config','--get','remote.origin.url'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{}}return sha(Buffer.from(`${resolve(root)}|${origin}`)).slice(0,16);}
/** Accept a checkout path, or the ID of a project that asset-index build has registered. */
export function resolveProject(value: string | undefined, stateRoot: string) {
  const isPath = value === undefined || isAbsolute(value) || /[\\/]/.test(value) || !!statSync(value, { throwIfNoEntry: false })?.isDirectory();
  if (isPath) {
    const root = resolve(value ?? '.');
    return { root, id: projectIdFor(root) };
  }
  const registry = resolve(stateRoot, 'state/projects', value, 'project.json');
  const root = existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf8')).repository_root : undefined;
  if (typeof root !== 'string') {
    throw new Error(`Unknown project ID: ${value}. Pass the project path, or run asset-index build --project PATH to register it.`);
  }
  return { root, id: value };
}
export function indexPath(stateRoot:string,repoId:string){return resolve(stateRoot,'state','projects',repoId,'asset-index.json');}
export function buildAssetIndex(projectRoot:string, projectId:string, stateRoot=projectRoot, persist=true):AssetIndex {const outPath=indexPath(stateRoot,projectId);const old:AssetIndex|undefined=existsSync(outPath)?JSON.parse(readFileSync(outPath,'utf8')):undefined;const oldByPath=new Map((old?.assets??[]).map(x=>[x.asset_path,x]));const assets:AssetRecord[]=[];const root=resolve(projectRoot,'Assets');for(const file of scanFiles(root)){const rel=relative(projectRoot,file).replaceAll('\\','/');if(isScreenshot(rel))continue;const st=statSync(file), ext=extFormat(file), oldRec=oldByPath.get(rel),guid=guidFor(file);if(old?.schema_version===INDEX_VERSION&&oldRec&&oldRec.byte_size===st.size&&oldRec.mtime_ns===Math.round(st.mtimeMs*1000000)) {assets.push({...oldRec,guid});continue;}const bytes=readFileSync(file), n=normalized(bytes,file), p=n.pixel;const kind:AssetKind=p?'image':ext==='svg'?'svg':fontExt.has(ext)?'font':imageExt.has(ext)?'image':'binary';const rec:AssetRecord={asset_path:rel,guid,kind,format:ext,byte_sha256:sha(bytes),normalized_sha256:n.hash,normalized_size:n.size,byte_size:bytes.length,source:oldRec?.source??'adopted',status:'verified',indexed_at:now(),mtime_ns:Math.round(st.mtimeMs*1000000),...(p?{width:p.width,height:p.height,channels:4,has_alpha:true,pixel_count:p.width*p.height}: {})};rec.candidate_key=candidateKey(rec);assets.push(rec);}const idx:AssetIndex={schema_version:INDEX_VERSION,project_id:projectId,generated_at:now(),assets};idx.secondary_index={};for(const a of assets){const k=a.candidate_key??candidateKey(a);(idx.secondary_index[k]??=[]).push(a.asset_path);}if(!persist)return idx;mkdirSync(dirname(outPath),{recursive:true});writeFileSync(resolve(dirname(outPath),'project.json.tmp'),JSON.stringify({project_id:projectId,repository_root:resolve(projectRoot),generated_at:idx.generated_at},null,2));renameSync(resolve(dirname(outPath),'project.json.tmp'),resolve(dirname(outPath),'project.json'));writeFileSync(outPath+'.tmp',JSON.stringify(idx,null,2));renameSync(outPath+'.tmp',outPath);return idx; }
export function loadAssetIndex(path: string): AssetIndex {
  const index = JSON.parse(readFileSync(path, 'utf8'));
  if (index.schema_version !== INDEX_VERSION) throw new Error(`Asset index is from an older version: ${path}. Run asset-index build again.`);
  return index;
}
function compare(a:Pixel,b:Pixel,tolerance=0){if(a.width!==b.width||a.height!==b.height)return 0;let matches=0,total=a.width*a.height;for(let i=0;i<a.data.length;i+=4){if(Math.abs(a.data[i]-b.data[i])<=tolerance&&Math.abs(a.data[i+1]-b.data[i+1])<=tolerance&&Math.abs(a.data[i+2]-b.data[i+2])<=tolerance&&Math.abs(a.data[i+3]-b.data[i+3])<=tolerance)matches++;}return matches/total;}
export function resolveAsset(input:ResolveInput,index:AssetIndex,projectRoot:string,options:{channel_tolerance?:number;minimum_similarity?:number}={}):ResolveResult {
 const started=Date.now(), threshold=options.minimum_similarity??RESOLVER_THRESHOLD, tolerance=options.channel_tolerance??0;
 try {
  const bytes=input.bytes, name=input.fileName??'asset.bin', n=normalized(bytes,name), p=n.pixel, byte=sha(bytes);
  let candidates=index.assets.filter(a=>a.byte_sha256===byte);
  let found=candidates.map(a=>({path:a.asset_path,guid:a.guid,similarity:1,method:'byte_sha256'}));
  if(!found.length){
   candidates=index.assets.filter(a=>a.normalized_sha256===n.hash && (!p || (a.width===p.width&&a.height===p.height)));
   found=candidates.map(a=>({path:a.asset_path,guid:a.guid,similarity:1,method:'normalized_sha256'}));
  }
  if(!found.length && p){
   const key=candidateKey({kind:'image',format:extFormat(name),width:p.width,height:p.height,channels:4,has_alpha:true,normalized_size:n.size,byte_size:bytes.length});
   const paths=new Set(index.secondary_index?.[key]??index.assets.filter(a=>a.candidate_key===key).map(a=>a.asset_path));
   for(const a of index.assets.filter(x=>paths.has(x.asset_path))){
    const q=decodeAsset(readFileSync(resolve(projectRoot,a.asset_path)),a.asset_path);
    if(q){const sim=compare(p,q,tolerance);if(sim>=threshold)found.push({path:a.asset_path,guid:a.guid,similarity:sim,method:'pixel_compare'});}
   }
  }
  const status=found.length===1?'MATCH':found.length>1?'AMBIGUOUS':'NOT_FOUND';
  return {status,figma_node_id:input.figma_node_id,candidates:found,selected_asset:status==='MATCH'?{path:found[0].path,guid:found[0].guid}:undefined,threshold,elapsed_ms:Date.now()-started};
 } catch(e){return {status:'ERROR',figma_node_id:input.figma_node_id,candidates:[],threshold,elapsed_ms:Date.now()-started,error:e instanceof Error?e.message:String(e)};}
}
export function recordNodeMapping(registryDir:string,fileKey:string,revision:string,result:ResolveResult){const p=resolve(registryDir,'figma',fileKey,'node-map.json');const old=existsSync(p)?JSON.parse(readFileSync(p,'utf8')):{figma_file_key:fileKey,figma_revision:revision,mappings:[]};old.figma_revision=revision;const i=old.mappings.findIndex((x:{figma_node_id?:string})=>x.figma_node_id===result.figma_node_id);const row={figma_node_id:result.figma_node_id,unity_asset_path:result.selected_asset?.path,unity_guid:result.selected_asset?.guid,match_method:result.candidates[0]?.method,similarity:result.candidates[0]?.similarity,verified_at:now()};if(i>=0)old.mappings[i]=row;else old.mappings.push(row);mkdirSync(dirname(p),{recursive:true});writeFileSync(p+'.tmp',JSON.stringify(old,null,2));renameSync(p+'.tmp',p);return p;}
export function validateAssetProvenance(registryDir:string,projectRoot:string,taskId?:string){
 const failures:string[]=[]; const registry=resolve(registryDir); if(!existsSync(registry)) return {valid:true,failures,task_id:taskId};
 const indexFile=resolve(registry,'asset-index.json'); let indexed=new Set<string>(); if(existsSync(indexFile)){try{indexed=new Set((loadAssetIndex(indexFile).assets??[]).map(a=>a.asset_path));}catch(e){failures.push(`invalid asset-index.json: ${e instanceof Error?e.message:String(e)}`);}}
 for(const f of scanFiles(resolve(projectRoot,'Assets'))){const rel=relative(projectRoot,f).replaceAll('\\','/');if(isScreenshot(rel)){failures.push(`screenshot frame cannot be production asset: ${rel}`);continue;}if(indexed.size&&!indexed.has(rel))failures.push(`production asset missing index record: ${rel}`);}
 for(const f of scanFiles(registry).filter(x=>x.endsWith('node-map.json'))){const m=JSON.parse(readFileSync(f,'utf8'));for(const row of m.mappings??[]){if(!row.unity_asset_path||!existsSync(resolve(projectRoot,row.unity_asset_path)))failures.push(`node-map target missing: ${row.unity_asset_path}`);if(typeof row.similarity==='number'&&row.similarity<RESOLVER_THRESHOLD)failures.push(`match below threshold: ${row.figma_node_id}`);}}
 return {valid:failures.length===0,failures,task_id:taskId};
}

export function assertImportAllowed(result:ResolveResult){ if(result.status==='AMBIGUOUS'||result.status==='ERROR') throw new Error(`Asset import blocked: ${result.status}${result.error?` - ${result.error}`:''}`); return result; }

export function importAssetThroughGate(sourcePath:string, projectRoot:string, index:AssetIndex, options:{figma_node_id?:string; fileKey?:string; revision?:string; registryRoot?:string; importPath?:string; sourceSha256?:string; stateRoot?:string}={}): {result:ResolveResult; imported_path?:string; index:AssetIndex} {
 const source=resolve(sourcePath); const bytes=readFileSync(source);
 if (options.sourceSha256 && sha(bytes) !== options.sourceSha256) throw new Error('Prepared source changed before import');
 const result=resolveAsset({bytes,fileName:source,figma_node_id:options.figma_node_id},index,projectRoot);
 if(result.status==='MATCH') return {result,index};
 if(result.status==='AMBIGUOUS'||result.status==='ERROR') return {result,index};
 const ext=extname(source).toLowerCase(); const base=basename(source,ext).replace(/[^a-zA-Z0-9_.-]+/g,'_')||'figma_asset'; let destination: string;
 if (options.importPath) {
  if (!/^Assets\/Figma\/[a-zA-Z0-9_-]+\.[a-z0-9]+$/.test(options.importPath)) throw new Error('Invalid prepared import path');
  const physicalProject = realpathSync(projectRoot);
  for (const folder of ['Assets', 'Assets/Figma']) {
   const dir = resolve(physicalProject, folder);
   if (!existsSync(dir) && folder !== 'Assets') mkdirSync(dir);
   if (realpathSync(dir) !== dir || !statSync(dir).isDirectory()) throw new Error('Import directory is outside task checkout');
  }
  destination = resolve(projectRoot, options.importPath);
  if (existsSync(destination + '.meta')) throw new Error('Import metadata already exists');
  writeFileSync(destination, bytes, { flag: 'wx' });
 } else {
  const dir=resolve(projectRoot,'Assets','Figma'); mkdirSync(dir,{recursive:true}); destination=resolve(dir,base+ext);
  let n=2; while(existsSync(destination)) destination=resolve(dir,`${base}_${n++}${ext}`);
  copyFileSync(source,destination);
 }
 const stateRoot=options.stateRoot??options.registryRoot??projectRoot;
 const next=buildAssetIndex(projectRoot,index.project_id,stateRoot); const imported=next.assets.find(a=>a.asset_path===relative(projectRoot,destination).replaceAll('\\','/')); if(imported) { imported.source='figma_import'; const persisted=indexPath(stateRoot,next.project_id); writeFileSync(persisted+'.tmp',JSON.stringify(next,null,2)); renameSync(persisted+'.tmp',persisted); }
 const finalResult=resolveAsset({bytes,fileName:source,figma_node_id:options.figma_node_id},next,projectRoot); if(options.fileKey&&options.revision&&options.registryRoot&&finalResult.status==='MATCH') recordNodeMapping(options.registryRoot,options.fileKey,options.revision,finalResult);
 return {result:finalResult,imported_path:relative(projectRoot,destination).replaceAll('\\','/'),index:next};
}
export function importAssetThroughStrictGate(input:{sourcePath:string;projectRoot:string;index:AssetIndex;fileKey:string;revision:string;figmaNodeId:string;registryRoot:string;stateRoot?:string}) {
 if (!input.fileKey || !input.revision || !input.figmaNodeId || !input.registryRoot) return {result:{status:'ERROR' as const,figma_node_id:input.figmaNodeId,candidates:[],threshold:RESOLVER_THRESHOLD,elapsed_ms:0,error:'BLOCKED: provenance file_key, revision, figma_node_id and registryRoot are required.'},index:input.index};
 const out=importAssetThroughGate(input.sourcePath,input.projectRoot,input.index,{figma_node_id:input.figmaNodeId,fileKey:input.fileKey,revision:input.revision,registryRoot:input.registryRoot,stateRoot:input.stateRoot});
 if (out.result.status==='MATCH' && !existsSync(resolve(input.registryRoot,'figma',input.fileKey,'node-map.json'))) return {...out,result:{...out.result,status:'ERROR' as const,error:'BLOCKED: provenance node mapping was not recorded.'}};
 return out;
}
