import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createUpdater, registerUpdates } from './updates.js'

async function fixture(t,version='0.2.0'){
  const tmp=await mkdtemp(join(tmpdir(),'ds-update-test-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const root=join(tmp,'plugin')
  await mkdir(join(root,'node_modules'),{recursive:true})
  const files=new Map()
  for(const name of ['index.js','updates.js','client.js','cordis.patch.yml','package.json','package-lock.json']){
    let body='export const demo = 1'
    if(name.endsWith('.json')||name.endsWith('.yml')) body=await readFile(new URL(name,import.meta.url),'utf8')
    function release(v){
      if(!name.endsWith('.json'))return body
      const data=JSON.parse(body)
      data.version=v
      if(data.packages)data.packages[''].version=v
      return JSON.stringify(data)
    }
    await writeFile(join(root,name),release('0.2.0'))
    files.set(name,Buffer.from(release(version)))
  }
  files.set('client.js',Buffer.from('export const demo = 2'))
  const fetch=async()=>({sha:'a'.repeat(40),files})
  return {root,files,app:opts=>createUpdater(root,{fetch,...opts}),client:()=>readFile(join(root,'client.js'),'utf8')}
}

test('same-version update requires confirmation, backs up, and is current after restart',async t=>{
  const {root,app,client}=await fixture(t)
  const u=app()
  const info=await u.run('check')
  assert.deepEqual(info.changes,['client.js'])
  await assert.rejects(u.run('install','wrong'),/过期/)
  assert.match(await client(),/1$/)
  const result=await u.run('install',info.ticket)
  assert.equal(result.restart,true)
  assert.match(await readFile(join(result.backup,'client.js'),'utf8'),/1$/)
  assert.match(await client(),/2$/)
  assert.equal((await app().run('check')).latestInstalled,true)
  await writeFile(join(root,'client.js'),'local changes')
  await assert.rejects(app().run('check'),/本地修改/)
})

test('version-only bump does not need npm, older releases cannot install',async t=>{
  const newer=await fixture(t,'0.10.0')
  const check=await newer.app().run('check')
  assert.equal(check.dependencies,false)
  const older=await fixture(t,'0.1.9')
  assert.equal((await older.app().run('check')).ahead,true)
})

test('rejects incomplete, malformed and out-of-scope files',async t=>{
  const {files,app}=await fixture(t)
  files.set('../escape.js',Buffer.from(''))
  await assert.rejects(app().run('check'),/路径/)
  files.delete('../escape.js')
  files.set('client.js',Buffer.from('const ='))
  await assert.rejects(app().run('check'),/解析/)
  files.delete('package.json')
  await assert.rejects(app().run('check'),/首次推送/)
})

test('protects Git checkouts and files edited after check',async t=>{
  const {root,app,client}=await fixture(t)
  const u=app(), info=await u.run('check')
  await writeFile(join(root,'client.js'),'draft')
  await assert.rejects(u.run('install',info.ticket),/变化/)
  assert.equal(await client(),'draft')
  await mkdir(join(root,'.git'))
  const status=await u.run('check')
  assert.equal(status.developer,true)
  assert.equal(status.ticket,undefined)
})

test('failed replacement rolls back and failed dependency install leaves original files alone',async t=>{
  const {app,client,files}=await fixture(t)
  let moves=0
  const u=app({move:async(a,b)=>{
    if(++moves===3)throw Error('interrupted')
    await rename(a,b)
  }})
  await assert.rejects(u.run('install',(await u.run('check')).ticket),/interrupted/)
  assert.match(await client(),/1$/)
  const lock=JSON.parse(files.get('package-lock.json'))
  lock.packages.extra={}
  files.set('package-lock.json',Buffer.from(JSON.stringify(lock)))
  const v=app({install:async()=>{throw Error('npm failure')}})
  await assert.rejects(v.run('install',(await v.run('check')).ticket),/npm failure/)
  assert.match(await client(),/1$/)
})

test('route requires host authentication and rejects unconfirmed installs',async()=>{
  const route=registerUpdates({webServer:{register:r=>r}})
  assert.equal(route.auth,'required')
  let code
  const res={setHeader(){},end(){code=this.statusCode}}
  await route.handler({method:'GET'},res)
  assert.equal(code,200)
  await route.handler({method:'POST',headers:{}},res)
  assert.equal(code,415)
  await route.handler({method:'POST',headers:{'content-type':'application/json','x-design-studio':'updates'},
    async *[Symbol.asyncIterator](){yield '{"action":"install"}'}},res)
  assert.equal(code,400)
})
