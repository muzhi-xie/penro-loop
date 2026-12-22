/** Isolate the flush barrier; this is not an application benchmark or a theoretical lower bound. */
import { openSync, fsyncSync, writeSync, closeSync, mkdtempSync, rmSync } from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {performance} from 'node:perf_hooks';
const dir=mkdtempSync(join(tmpdir(),'penro-barrier-')), sample=Buffer.alloc(256);
try {
  for(const mode of ['buffered','fsync']){
    const fd=openSync(join(dir,mode),'wx',0o600), times=[];
    try {
      for(let i=0;i<500;i++) {
        const t=performance.now();
        if(writeSync(fd,sample)!==sample.length)throw Error('Short test write');
        if(mode==='fsync')fsyncSync(fd);
        times.push(performance.now()-t);
      }
      fsyncSync(fd);
    } finally {closeSync(fd)}
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({mode,rows:times.length,rowBytes:sample.length,node:process.version,medianMs:times[249],p95Ms:times[474]}));
  }
} finally { rmSync(dir,{recursive:true,force:true}) }
