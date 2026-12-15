import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { createUpdater, readSnapshot, registerUpdates } from './updates.js'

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
  const repair=app()
  const plan=await repair.run('check')
  assert.deepEqual(plan.conflicts,['client.js'])
  assert.equal(await client(),'local changes')
  const installed=await repair.run('install',plan.ticket)
  assert.equal(await readFile(join(installed.backup,'client.js'),'utf8'),'local changes')
  assert.match(await client(),/2$/)
  assert.equal((await app().run('check')).latestInstalled,true)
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

test('a feature-only change reaches the installed package without dependency installation',async t=>{
  const {root,files,app}=await fixture(t)
  await writeFile(join(root,'client.js'),files.get('client.js'))
  const pkg=JSON.parse(files.get('package.json'))
  const enabled=['projects','dashboard']
  pkg.designStudioFeatures=enabled
  files.set('package.json',Buffer.from(JSON.stringify(pkg)))
  const updater=app()
  const info=await updater.run('check')
  assert.deepEqual(info.changes,['package.json'])
  assert.equal(info.dependencies,false)
  await updater.run('install',info.ticket)
  assert.deepEqual(JSON.parse(await readFile(join(root,'package.json'))).designStudioFeatures,enabled)
  delete pkg.designStudioFeatures
  files.set('package.json',Buffer.from(JSON.stringify(pkg)))
  await assert.rejects(app().run('check'),/缺少发布范围/)
})

test('HTTPS snapshots accept only known regular files and validate the archive commit',()=>{
  const sha='f'.repeat(40)
  function entry(name,content,type='0'){
    const header=Buffer.alloc(512)
    header.write(name)
    header.write(content.length.toString(8).padStart(11,'0'),124)
    header.fill(32,148,156)
    header.write(type,156)
    header.write(header.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148)
    return Buffer.concat([header,Buffer.from(content),Buffer.alloc((512-content.length%512)%512)])
  }
  const archive=(...entries)=>gzipSync(Buffer.concat([...entries,Buffer.alloc(1024)]))
  const meta=entry('pax_global_header','52 comment='+sha+'\n','g')
  const pkg=entry('DesignStudio-main/package.json','{}')
  const snapshot=readSnapshot(archive(meta,pkg,entry('DesignStudio-main/client.js','test'),
    entry('DesignStudio-main/../bad.js','bad'),entry('DesignStudio-main/README.md','ignored')))
  assert.equal(snapshot.sha,sha)
  assert.deepEqual([...snapshot.files.keys()],['package.json','client.js'])
  assert.throws(()=>readSnapshot(archive(pkg)),/验证/)
  assert.throws(()=>readSnapshot(archive(meta,pkg,entry('DesignStudio-main/index.js','bad','2'))),/类型/)
  assert.throws(()=>readSnapshot(archive(meta,pkg,entry('DesignStudio-main/test.js',''),entry('DesignStudio-main/Test.js',''))),/名称/)
})

test('backup on local conflict respects subsequent edits, rollback, and unrelated user data',async t=>{
  const {app,client,root,files}=await fixture(t)
  const u=app()
  await u.run('install',(await u.run('check')).ticket)
  const edit=body=>writeFile(join(root,'client.js'),body)
  await edit('customized')
  await writeFile(join(root,'user.json'),'unrelated')
  const v=app()
  const info=await v.run('check')
  await edit('second edit')
  await assert.rejects(v.run('install',info.ticket),/变化/)
  assert.equal(await client(),'second edit')
  const broken=app({move:async(a,b)=>{
    if(b===join(root,'client.js'))throw Error('interrupted')
    await rename(a,b)
  }})
  await assert.rejects(broken.run('install',(await broken.run('check')).ticket),/interrupted/)
  assert.equal(await client(),'second edit')
  const pkg=JSON.parse(files.get('package.json'))
  const lock=JSON.parse(files.get('package-lock.json'))
  pkg.version=lock.version=lock.packages[''].version='0.3.1'
  files.set('package.json',Buffer.from(JSON.stringify(pkg)))
  files.set('package-lock.json',Buffer.from(JSON.stringify(lock)))
  const next=app()
  const result=await next.run('install',(await next.run('check')).ticket)
  assert.equal(result.current,'0.3.1')
  assert.equal(await readFile(join(result.backup,'client.js'),'utf8'),'second edit')
  assert.equal(await readFile(join(root,'user.json'),'utf8'),'unrelated')
  assert.equal((await app().run('check')).latestInstalled,true)
})
