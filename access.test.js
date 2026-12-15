import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {accessControl} from './access.js'
import {mkdtemp,mkdir,readFile,writeFile,rm,copyFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {releaseScope,catalog} from './release.js'
import {studioMcp} from './mcp-tools.js'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'

function fixture(t){
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)')
  t.after(()=>db.close())
  let now=0
  const access=accessControl(()=>db,()=>now)
  const password=randomUUID()
  return {db,access,password,tick:ms=>{now+=ms}}
}

test('first enrollment is exclusive, secrets stay out of status and plaintext storage, sessions expire',async t=>{
  const {db,access:a,password,tick}=fixture(t)
  assert.equal((await a.manage({operation:'status'})).role,'personal')
  await assert.rejects(a.manage({operation:'setup',password:'short'}))
  const first=await a.manage({operation:'setup',password})
  const admin=first.token
  assert.equal(first.role,'manager')
  assert.equal((await a.manage({operation:'status'})).role,'member')
  await assert.rejects(a.manage({operation:'setup',password:randomUUID()}))
  const row=db.prepare('SELECT value FROM settings').get().value
  assert.ok(!row.includes(password)&&!row.includes(admin))
  assert.ok(!JSON.stringify(await a.manage({operation:'status'},admin)).includes(admin))
  assert.throws(()=>a.requireAccess('reports','pretend'))
  a.requireAccess('reports',admin)
  tick(15*60000)
  assert.throws(()=>a.requireAccess('reports',admin))
  assert.equal((await a.manage({operation:'status'},admin)).role,'member')
  await assert.rejects(a.manage({operation:'save',policy:first.policy,revision:1},admin))
  const restarted=accessControl(()=>db)
  assert.throws(()=>restarted.requireAccess('reports',admin))
  await assert.rejects(restarted.manage({operation:'login',password:randomUUID()}))
  const second=await restarted.manage({operation:'login',password})
  const next=randomUUID()
  const changed=await restarted.manage({operation:'password',previous:password,password:next,revision:1},second.token)
  assert.throws(()=>restarted.requireAccess('reports',second.token))
  restarted.requireAccess('reports',changed.token)
  await assert.rejects(restarted.manage({operation:'login',password}))
  await restarted.manage({operation:'lock'},changed.token)
  assert.throws(()=>restarted.requireAccess('reports',changed.token))
  assert.equal((await restarted.manage({operation:'login',password:next})).role,'manager')
})

test('only the active manager can change a complete, current policy; data rights do not change release scope',async t=>{
  const {access:a,password}=fixture(t)
  const {token,policy,revision}=await a.manage({operation:'setup',password})
  const save=(p,key)=>a.manage({operation:'save',policy:p,revision},key)
  await assert.rejects(save(policy))
  await assert.rejects(save({...policy,admin:true},token))
  await assert.rejects(save({...policy,files:1},token))
  const closed=Object.fromEntries(Object.keys(policy).map(k=>[k,false]))
  await save(closed,token)
  await assert.rejects(save(policy,token))
  assert.throws(()=>a.project({action:'assets'}),/授权/)
  a.project({action:'assets'},token)
  assert.throws(()=>a.tool('get_usage_report',{}),/授权/)
  a.project({action:'saveTemplate'})
  assert.deepEqual((await a.manage({operation:'status'})).policy,closed)
})

test('release editing requires a manager in the source checkout and cannot widen an installed edition',async t=>{
  const {db,password}=fixture(t)
  const source=await mkdtemp(join(tmpdir(),'ds-release-'))
  t.after(()=>rm(source,{recursive:true,force:true}))
  const installed=join(source,'dist')
  await mkdir(installed)
  await mkdir(join(source,'.git'))
  const file=join(source,'package.json')
  const pkg=JSON.parse(await readFile(new URL('./package.json',import.meta.url)))
  pkg.designStudioFeatures=catalog.map(f=>f.id)
  await writeFile(file,JSON.stringify(pkg))
  const full=releaseScope(source)
  const manager=accessControl(()=>db,Date.now,full)
  const {draft,token}=await manager.manage({operation:'setup',password})
  const scope={operation:'release',selected:['components','analytics'],hash:draft.hash}
  await assert.rejects(manager.manage(scope),/解锁/)
  await assert.rejects(manager.manage({...scope,selected:['export']},token),/依赖/)
  await assert.rejects(manager.manage({...scope,selected:['unknown']},token))
  await manager.manage(scope,token)
  await assert.rejects(manager.manage(scope,token),/变化/)
  const stored=JSON.parse(await readFile(file))
  assert.deepEqual(stored,{...pkg,designStudioFeatures:scope.selected})
  assert.equal(releaseScope(source).active.dashboard,true)
  await copyFile(file,join(installed,'package.json'))
  const edition=accessControl(()=>db,Date.now,releaseScope(installed))
  const locked=await edition.manage({operation:'login',password})
  assert.equal(locked.draft,null)
  await assert.rejects(edition.manage(scope,locked.token),/源码目录/)
  for(const [action,key] of [
    ['create'],['scan'],['add'],['remove'],['saveTemplate'],['templates'],['skills'],
    ['templateSkills','id'],['projectSkills','id'],['assets'],['assetAdd'],['assetVariants'],
    ['generate'],['tokens'],['tokenStory'],['tokenMap'],['tokenExport'],['designAssets','publish'],['systems']
  ])assert.throws(()=>edition.project({action,key},locked.token),/未开放/)
  edition.project({action:'components'})
  assert.throws(()=>edition.tool('apply_change',{}),/未开放/)
  const api=studioMcp(()=>{throw Error('unexpected call')},{live:true,access:edition,board:{access:edition}})
  const client=new Client({name:'release-test',version:'1'})
  const [a,b]=InMemoryTransport.createLinkedPair()
  t.after(async()=>{await client.close();await api.close()})
  await Promise.all([api.connect(a),client.connect(b)])
  const names=(await client.listTools()).tools.map(t=>t.name)
  assert.ok(names.includes('search_components')&&names.includes('get_usage_report'))
  assert.ok(!names.some(name=>name.startsWith('plan_')||['apply_change','list_design_files','search_tokens','list_tasks','list_templates'].includes(name)))
})
