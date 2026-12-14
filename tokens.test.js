import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,realpath,writeFile,readFile,mkdir,rm,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {registerProjects} from './projects.js'
import {scanTokens,tokenJSON,syncStory} from './tokens.js'

async function project(t){
  const path=await realpath(await mkdtemp(join(tmpdir(),'ds-token-')))
  t.after(()=>rm(path,{recursive:true,force:true}))
  await writeFile(join(path,'package.json'),'{}')
  return path
}
test('preserve scopes, aliases, duplicates, near colors and audit lines',async t=>{
  const path=await project(t)
  await writeFile(join(path,'style.css'),':root{--brand:#fff;--other:rgb(255 255 255);--near:#fdfdfd;--primary:var(--brand);--gap:4px;--a:var(--b);--b:var(--a)}\n.dark{--brand:black;--primary:var(--brand)}\na{padding:8px;color:var(--brand)}')
  await symlink(join(path,'style.css'),join(path,'other.css'))
  const {items,pairs,hard}=await scanTokens(path)
  assert.equal(items.length,9)
  assert.equal(items.filter(i=>i.issue).length,2)
  assert.equal(pairs.filter(p=>p.same).length,1)
  assert.equal(pairs.filter(p=>!p.same).length,2)
  assert.equal(hard.length,1)
  assert.equal(hard[0].line,3)
  const values=tokenJSON(items)
  assert.equal(values.primary.$value,'{brand}')
  assert.equal(values['primary-2'].$value,'{brand-2}')
  assert.deepEqual(values.gap.$value,{value:4,unit:'px'})
})
test('static Tailwind v3 and v4 with TS and no execution',async t=>{
  const path=await project(t)
  await writeFile(join(path,'tailwind.config.ts'),"throw Error('never execute'); export default {theme:{extend:{colors:{brand:{50:'#fed',700:'#abc'}},fontSize:{lg:['18px',{lineHeight:'24px'}]},fontFamily:{sans:['Inter','Arial']},boxShadow:{card:'0 0 4px black'},spacing:{sm:calc()}}}} satisfies Config")
  await writeFile(join(path,'app.css'),'@theme {--color-red-500:oklch(70% 0.1 45);--radius-card:1rem}')
  const {items,warnings}=await scanTokens(path)
  assert.equal(items.length,8)
  assert.ok(items.every(i=>i.source==='Tailwind'))
  assert.ok(items.some(i=>i.kind==='行高'&&i.value==='24px'))
  assert.equal(warnings.length,1)
})
test('sync under stories, repeat safely, do not overwrite manual story',async t=>{
  const path=await project(t)
  await mkdir(join(path,'.storybook'))
  await writeFile(join(path,'.storybook/main.ts'),"export default {framework:'@storybook/html-vite',stories:['../stories/**/*.stories.js']}")
  const {file}=await syncStory(path,[])
  assert.equal(file,join(path,'stories/DesignStudioTokens.stories.js'))
  await syncStory(path,[])
  await writeFile(file,'manual')
  await assert.rejects(syncStory(path,[]))
  assert.equal(await readFile(file,'utf8'),'manual')
})
test('project API saves and clears MasterGo links in exported JSON',async t=>{
  const path=await project(t)
  await writeFile(join(path,'tokens.css'),':root{--brand:red}')
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE projects(path TEXT PRIMARY KEY,info TEXT)')
  db.prepare('INSERT INTO projects VALUES(?,?)').run(path,'{}')
  let handler
  const dispose=registerProjects({webServer:{register(route){if(route.path==='/design-studio/projects')handler=route.handler;return ()=>{}}}},()=>db,path)
  t.after(()=>{dispose();db.close()})
  let key
  async function call(action,name){
    let data
    await handler({method:'POST',headers:{'content-type':'application/json'},setEncoding(){},async *[Symbol.asyncIterator](){yield JSON.stringify({action,path,key,name})}},{setHeader(){},end(s){data=JSON.parse(s)}})
    assert.ok(!data.error,data.error)
    return data
  }
  key=(await call('tokens')).items[0].link
  await call('tokenMap','Primary/500')
  assert.equal((await call('tokenExport')).json.brand.$extensions['design.studio'].masterGo,'Primary/500')
  await writeFile(join(path,'a.css'),':root{--brand:blue}')
  const again=(await call('tokenExport')).json
  assert.equal(again.brand.$extensions['design.studio'].masterGo,undefined)
  assert.equal(again['brand-2'].$extensions['design.studio'].masterGo,'Primary/500')
  await call('tokenMap','')
  assert.deepEqual((await call('tokens')).mapping,{})
})

test('numeric weights and aliases stay numeric while hex colors keep their swatches',async t=>{
  const path=await project(t)
  await writeFile(join(path,'style.css'),':root{--font-weight-bold:700;--strong:var(--font-weight-bold);--ink:#700;--course-title-selected-size:24px}')
  const {items,pairs}=await scanTokens(path)
  assert.deepEqual(items.map(t=>t.kind),['字重','字重','颜色','字号'])
  assert.equal(tokenJSON(items)['font-weight-bold'].$type,'number')
  assert.equal(items[2].hex,'#770000ff')
  assert.equal(pairs.length,0)
})
