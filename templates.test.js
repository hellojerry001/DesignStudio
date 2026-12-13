import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdtemp,writeFile,readFile,rm,symlink,realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStarter } from './starter.js'
import { templateStore } from './templates.js'
import { inspect } from './projects.js'

test('local, existing project and Git snapshots retain independent versions',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'studio-templates-')))
  const db=new DatabaseSync(':memory:')
  t.after(()=>{db.close();return rm(root,{recursive:true,force:true})})
  const source=await createStarter(root,'sample','pc')
  db.exec('CREATE TABLE projects(path TEXT)')
  db.prepare('INSERT INTO projects VALUES(?)').run(source)
  const store=templateStore(db,join(root,'store'),inspect)
  const input={source,kind:'local',version:'1',name:'Demo',device:'pc',scope:'team',components:'button.js',tokens:'tokens.css',skill:'.agents/skills/design-development'}
  await writeFile(join(source,'.env'),'private')
  await symlink('/etc/hosts',join(source,'skip'))
  const first=await store.add(input)
  await writeFile(join(source,'tokens.css'),'new')
  const second=await store.add({...input,family:first.id,version:'2',kind:'project'})
  assert.equal(first.family,second.family)
  await assert.rejects(store.add({...input,family:first.id}),/版本号/)
  await assert.rejects(store.add({...input,skill:'../bad'}),/相对路径/)
  const git=(...args)=>execFileSync('git',args,{cwd:source})
  git('init','-q','-b','demo')
  git('add','.')
  git('-c','user.name=Demo','-c','user.email=test@example.invalid','commit','-qm','test')
  const third=await store.add({...input,kind:'git',ref:'demo'})
  assert.ok(third.commit)
  const copy=await store.create(root,'copied',first.id)
  await assert.rejects(store.create(root,'copied',first.id),{code:'EEXIST'})
  for(const file of ['.env','skip'])await assert.rejects(readFile(join(copy,file)),{code:'ENOENT'})
  assert.match(await readFile(join(copy,'AGENTS.md'),'utf8'),/button.js/)
  assert.match(await readFile(join(copy,'tokens.css'),'utf8'),/--brand/)
  assert.equal((await inspect(copy)).name,'copied')
  assert.equal(await readFile(join(await store.create(root,'git-copy',third.id),'tokens.css'),'utf8'),'new')
})

test('ZMI team snapshots substitute project identity and expose a configurable port',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'studio-zmi-')))
  const db=new DatabaseSync(':memory:')
  t.after(()=>{db.close();return rm(root,{recursive:true,force:true})})
  const source=await mkdtemp(join(root,'source-'))
  const store=templateStore(db,join(root,'store'),inspect)
  await writeFile(join(source,'package.json'),'{"name":"__PB_SLUG__","scripts":{"serve":"zmi serve"}}')
  await writeFile(join(source,'.pb-scaffold.json'),'{"portStart":8200}')
  await writeFile(join(source,'zmi.config.js'),"module.exports={port:__PB_PORT__,appId:'__PB_SLUG__'}")
  await writeFile(join(source,'publish.json'),'{"appKey":"__PB_SLUG__"}')
  const meta=await store.add({source,kind:'local',scope:'team',device:'mobile',version:'1',name:'Mobile'})
  const path=await store.create(root,'demo',meta.id)
  assert.equal((await inspect(path)).ports.serve,8200)
  assert.equal(JSON.parse(await readFile(join(path,'publish.json'))).appKey,'demo')
  assert.match(await readFile(join(source,'zmi.config.js'),'utf8'),/__PB_PORT__/)
})
