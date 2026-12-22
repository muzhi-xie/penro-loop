/**
 * Offline, conservative rollback to the journal format of upstream 5a6ffa4.
 * Stop all writers; keep a separate full backup. No source mutation, no overwrite.
 * node scripts/export-v1-session.mjs [--dry-run] SOURCE_DIRECTORY NEW_DIRECTORY
 * Deliberately refuses forks, evidence-bearing summaries, nonempty external blobs,
 * unknown sidecars, symlinks and path-dependent references. Use the current reader for those.
 */
import {createReadStream,openSync,closeSync,readSync,writeFileSync,fsyncSync,fstatSync,realpathSync,lstatSync,
  mkdirSync,readdirSync,linkSync,unlinkSync,copyFileSync,chmodSync} from 'node:fs';
import {basename,dirname,join,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {journalEvents} from '../src/journal-io.ts';

const fail=s=>{throw Error(s)};
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join('/');
const under=(p,q)=>{const r=relative(p,q);return !r||(!r.startsWith('..'+sep)&&r!=='..'&&!r.startsWith(sep))};
const keys=(obj,allowed)=>Object.keys(obj).every(k=>allowed.includes(k));
export async function exportV1Session(source,destination,dryRun=false) {
  if(lstatSync(source).isSymbolicLink())fail('Use the real source directory, not a symlink.');
  source=realpathSync(source);
  destination=join(realpathSync(dirname(resolve(destination))),basename(resolve(destination)));
  if(under(source,destination)||under(destination,source)||lstatSync(destination,{throwIfNoEntry:false}))
    fail('Use a new, nonexistent directory outside the source; never replace an existing destination.');
  // A refusal leaves no target directory. A second pass also rechecks the stopped source while copying.
  if(!dryRun) await exportV1Session(source,destination,true);
  const inputs=new Map();
  function take(name) {
    const p=join(source,name), st=lstatSync(p);
    if(st.isSymbolicLink()||(!st.isDirectory()&&!st.isFile()))fail('Unsupported archive entry: '+name);
    inputs.set(name,stamp(st));return st;
  }
  for(const name of readdirSync(source)) {
    const st=take(name);
    if(['catalog','tool-out'].includes(name)){
      if(!st.isDirectory()||readdirSync(join(source,name)).length)fail('Cannot safely downgrade nonempty archive assets: '+name);
    } else if(!['history.jsonl','active.json','history.txt','.penro-writer.sqlite'].includes(name)||!st.isFile())
      fail('Unknown archive entry: '+name);
  }
  const journal=join(source,'history.jsonl');if(!inputs.has('history.jsonl'))fail('Missing history.jsonl');
  const src=openSync(journal,'r'), size=fstatSync(src).size, last=Buffer.alloc(1), tempName='.incomplete-'+randomUUID();
  const tmp=join(destination,tempName);let out, createdTemp=false;
  try {
    if(size&&(readSync(src,last,0,1,size-1)!==1||last[0]!==10))fail('Unterminated source; reopen safely with current reader first.');
    // Create exclusively. Keep the journal under a temporary name until every check succeeds.
    if(!dryRun){mkdirSync(destination,{mode:0o700});out=openSync(tmp,'wx',0o600);createdTemp=true;}
    const facts=new Map(),ids=new Set(),versions=new Set();let base=[],session,events=0,bytes=0;
    if(size) {
      const input=createReadStream(journal,{fd:src,autoClose:false,start:0,end:size-1});
      for await(const line of createInterface({input,crlfDelay:Infinity})) {
        if(!line)continue;
        for(let e of journalEvents(JSON.parse(line))) {
          if(e.kind==='fact'){
            const n=e.node, body=JSON.stringify(n);
            if(!keys(n,['id','sources','messages','text','complete','commit','hostKey'])||body.includes('<penro_directory>')||body.includes('@@json-layout ')||body.includes('@@continued ')||
                body.includes(source)||/(?:history\.txt:|tool-out[\\/]|\.penro[\\/]|\/catalog\/)/.test(body))
              fail('Cannot preserve evidence or path-dependent content in the legacy reader.');
            if(createHash('sha256').update(body).digest('hex')!==e.key)fail('Revision mismatch');
            facts.set(e.key,n.id);ids.add(n.id);
          }else if(e.kind==='original'){
            if(facts.get(e.key)!==e.id)fail('Invalid original fact');
          }else if(e.kind==='version'){
            if(e.value.meta.origin||!keys(e.value.meta,['session','nextId','base','edits','omittedCalls','receipts'])||
                (e.value.parent&&!versions.has(e.value.parent))||!Object.entries(e.value.refs).every(([id,k])=>facts.get(k)===id))
              fail('Unsupported fork, version metadata or dangling revision.');
            versions.add(e.value.id);
          }else if(e.kind==='adopt'){
            if(!versions.has(e.version))fail('Unknown adopted version');
          }else if(e.kind==='live'||e.kind==='live-delta'){
            const d=e.value;
            if((session!==undefined&&session!==d.session)||!Number.isSafeInteger(d.nextId)||d.nextId<1)fail('Invalid session');
            if(e.kind==='live')base=[];
            const keep=e.kind==='live'?0:d.keep, add=e.kind==='live'?d.base:d.append;
            if(!Number.isSafeInteger(keep)||keep<0||keep>base.length||!Array.isArray(add)||!add.every(id=>ids.has(id)))fail('Invalid prefix delta');
            base.length=keep;for(const id of add)base.push(id);session=d.session;
            e={kind:'live',value:{session,nextId:d.nextId,base}};
          }else fail('Unknown journal event');
          const encoded=JSON.stringify(e)+'\n';events++;bytes+=Buffer.byteLength(encoded);if(!dryRun)writeFileSync(out,encoded);
        }
      }
    }
    // Normal stopped sessions may have an existing readable projection, but never copy the writer lock or stale active.json.
    const copy=inputs.has('history.txt');
    if(!dryRun&&copy) {copyFileSync(join(source,'history.txt'),join(destination,'history.txt'),1);chmodSync(join(destination,'history.txt'),0o600);}
    if(readdirSync(source).length!==inputs.size||[...inputs].some(([k,v])=>stamp(lstatSync(join(source,k)))!==v))fail('Source changed; stop writers first.');
    if(!dryRun) {
      for(const n of ['catalog','tool-out'])if(inputs.has(n))mkdirSync(join(destination,n),{mode:0o700});
      fsyncSync(out);closeSync(out);out=undefined;linkSync(tmp,join(destination,'history.jsonl'));
    }
    return {dryRun,events,expandedJournalBytes:bytes,includesReadableProjection:copy,sourceJournalBytes:size};
  } finally {
    if(out!==undefined)closeSync(out);closeSync(src);if(createdTemp)unlinkSync(tmp);
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2),dry=args[0]==='--dry-run';if(dry)args.shift();
  if(args.length!==2)fail('Usage: node scripts/export-v1-session.mjs [--dry-run] SOURCE_DIRECTORY NEW_DIRECTORY');
  console.log(await exportV1Session(args[0],args[1],dry));
}
