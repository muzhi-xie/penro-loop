import {createRequire} from 'node:module';
import {readdirSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
for (const base of process.argv.slice(2)){
const root=resolve(base),ts=createRequire(join(root,'package.json'))('typescript');
const files=['src','integrations'].flatMap(d=>readdirSync(join(root,d),{recursive:true}).filter(f=>f.endsWith('.ts')).map(f=>join(d,f)));
const c={files:files.length,if:0,ternary:0,cases:0,loops:0};
for(const f of files){const tree=ts.createSourceFile(f,readFileSync(join(root,f),'utf8'),ts.ScriptTarget.Latest,true);
function visit(n){if(ts.isIfStatement(n))c.if++;if(ts.isConditionalExpression(n))c.ternary++;if(ts.isCaseClause(n))c.cases++;if(ts.isIterationStatement(n,false))c.loops++;ts.forEachChild(n,visit);}visit(tree)}
console.log(JSON.stringify(c))}
