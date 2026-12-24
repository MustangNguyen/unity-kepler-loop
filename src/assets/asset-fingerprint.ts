import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
export interface AssetFingerprint { byte_sha256:string; normalized_sha256:string; byte_size:number; normalized_size:number; }
export function fingerprintFile(path:string): AssetFingerprint { if(!existsSync(path)) throw new Error(`Asset file missing: ${path}`); const b=readFileSync(path); const hash=createHash('sha256').update(b).digest('hex'); return {byte_sha256:hash,normalized_sha256:hash,byte_size:statSync(path).size,normalized_size:b.length}; }
export function fingerprintProjectAsset(projectRoot:string,path:string){return fingerprintFile(resolve(projectRoot,path));}
