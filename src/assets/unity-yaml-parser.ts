import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';

export interface UnityReference { source_file:string; document_type:'scene'|'prefab'|'asset'|'uxml'; game_object?:string; game_object_file_id?:string; component_type?:string; component_file_id?:string; field?:string; field_path?:string; guid?:string; file_id?:string; asset_path?:string; }
export interface UnityParseResult { references: UnityReference[]; diagnostics: string[]; }
const typeFor=(p:string):UnityReference['document_type']=>p.endsWith('.unity')?'scene':p.endsWith('.prefab')?'prefab':p.endsWith('.uxml')?'uxml':'asset';
const builtins=new Map([['1','GameObject'],['4','Transform'],['20','Camera'],['33','MeshRenderer'],['114','MonoBehaviour'],['54','Rigidbody'],[' BoxCollider','BoxCollider']]);
const cache=new Map<string,{mtime:number;size:number;result:UnityParseResult}>();
export function parseUnityYaml(path:string, projectRoot?:string):UnityParseResult {
  const st=statSync(path); const key=`${path}|unity-yaml-v1`; const hit=cache.get(key); if(hit&&hit.mtime===st.mtimeMs&&hit.size===st.size)return hit.result;
  const text=readFileSync(path,'utf8'); const lines=text.split(/\r?\n/); const refs:UnityReference[]=[]; const diagnostics:string[]=[];
  let current:{id?:string; type?:string; name?:string; scriptGuid?:string}={}; let block:string[]=[];
  const flush=()=>{ if(!block.length)return; const header=block[0].match(/^--- !u!(\d+) &(-?\d+)/); if(!header){block=[];return;} const [,type,id]=header; const content=block.slice(1); const go=current; const componentType=builtins.get(type)??(type==='114'&&current.scriptGuid?`SCRIPT:${current.scriptGuid}`:'UNKNOWN_COMPONENT');
    if(type==='1'){const nm=content.find(x=>/^  m_Name:/.test(x))?.replace(/^  m_Name:\s*/,'').trim(); current={id,type,name:nm}; block=[];return;}
    if(type==='114') current.scriptGuid=content.find(x=>/m_Script:\s*\{/.test(x))?.match(/guid:\s*([a-f0-9]+)/)?.[1];
    const fieldRe=/^\s{2}([A-Za-z_][\w.]*)\s*:\s*(.*)$/; for(const line of content){const m=line.match(fieldRe); if(!m)continue; const object=m[2].match(/\{[^}]*fileID:\s*(-?\d+)[^}]*guid:\s*([a-f0-9]+)[^}]*\}/); if(!object)continue; refs.push({source_file:projectRoot?relative(projectRoot,path).replaceAll('\\','/'):path,document_type:typeFor(path),game_object:go.name,game_object_file_id:go.id,component_type:componentType,component_file_id:id,field:m[1],field_path:m[1],guid:object[2],file_id:object[1]}); }
    block=[];
  };
  for(const line of lines){if(line.startsWith('--- !u')){flush();block=[line];}else if(block.length)block.push(line);} flush();
  if(!text.includes('%YAML')) diagnostics.push('Missing Unity YAML header.');
  const result={references:refs,diagnostics}; cache.set(key,{mtime:st.mtimeMs,size:st.size,result}); return result;
}
export function parseUnityFiles(projectRoot:string, paths?:string[]):UnityParseResult { const all:UnityParseResult={references:[],diagnostics:[]}; const list=paths?.map(p=>resolve(projectRoot,p))??[]; for(const p of list){if(existsSync(p)){const r=parseUnityYaml(p,projectRoot);all.references.push(...r.references);all.diagnostics.push(...r.diagnostics.map(d=>`${p}: ${d}`));}} return all; }
