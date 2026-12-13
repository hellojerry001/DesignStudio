import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {realpath,mkdtemp,readFile,writeFile,rm,symlink,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {skills,applySkills,catalog} from './studio-skills.js'
import {linkInfo,designFiles,variants} from './design-files.js'
import {registerProjects} from './projects.js'

async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'design-harness-')))
  const db=new DatabaseSync(':memory:')
  t.after(()=>{db.close();return rm(root,{recursive:true,force:true})})
  return {root,db}
}
test('twelve skills preserve custom edits after disable and restore',async t=>{
  const {root,db}=await fixture(t)
  assert.equal(catalog.length,12)
  for(const s of catalog){
    assert.ok(s.body.startsWith('---\nname: '+s.id+'\n'))
    await skills(db,root,null,s.id,true)
  }
  assert.equal((await skills(db,root)).enabled.length,12)
  const file=join(root,'.agents/skills/design-audit/SKILL.md')
  await writeFile(file,'custom')
  await skills(db,root,null,'design-audit',false)
  await assert.rejects(readFile(file))
  await skills(db,root,null,'design-audit',true)
  assert.equal(await readFile(file,'utf8'),'custom')
  await assert.rejects(skills(db,root,null,'../../bad',true))
})
test('deny symlink traversal',async t=>{
  const {root,db}=await fixture(t)
  await symlink(root,join(root,'.agents'))
  await assert.rejects(skills(db,root,null,'design-audit',true))
})
test('template scopes do not leak',async t=>{
  const {root,db}=await fixture(t)
  await skills(db,null,'team1','ui-polish',true)
  await applySkills(db,root,'team2')
  assert.deepEqual((await skills(db,root)).enabled,[])
  await applySkills(db,root,'team1')
  assert.deepEqual((await skills(db,root)).enabled,['ui-polish'])
  await skills(db,null,'team1','ui-polish',false)
  assert.deepEqual((await skills(db,null,'team1')).enabled,[])
})
test('offline assets, file and node identity, version history, variants',async t=>{
  const {root,db}=await fixture(t)
  const url='https://mastergo.com/goto/example?page_id=M&layer_id=8:10&file=123'
  assert.equal(linkInfo(url+' 邀请您').node,'8:10')
  assert.throws(()=>linkInfo('https://mastergo.com.example.org/file/123'))
  await designFiles(db,root,root,'assetAdd',{url})
  const {assets}=await designFiles(db,root,root,'assetAdd',{file:'test.html',content:Buffer.from('<div>Test</div>').toString('base64')})
  assert.equal(assets.length,2)
  assert.equal(assets[0].issues.length,1)
  assert.equal(await readFile(assets[0].file,'utf8'),'<div>Test</div>')
  assert.match(variants('Button',['Disabled'],'<p>{{state}}</p>'),/data-variant-state="Disabled"/)
})
test('API uses bound skills for newly created projects',async t=>{
  const {root,db}=await fixture(t)
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)')
  db.prepare('INSERT INTO settings VALUES(?,?)').run('folder',root)
  let handler
  const close=registerProjects({webServer:{register(route){if(route.path==='/design-studio/projects')handler=route.handler;return ()=>{}}}},()=>db,root)
  try{
    async function call(action,params){
      let data
      await handler({method:'POST',headers:{'content-type':'application/json'},setEncoding(){},async *[Symbol.asyncIterator](){yield JSON.stringify({action,...params})}},{setHeader(){},end(s){data=JSON.parse(s)}})
      assert.ok(!data.error,data.error)
      return data
    }
    await call('templateSkills',{templateId:'pc',key:'design-audit',options:{enable:true}})
    const {target}=await call('create',{type:'pc',name:'sample'})
    assert.deepEqual((await call('projectSkills',{path:target})).enabled,['design-development','design-asset-review','design-asset-contribution','design-system-upgrade','design-audit'])
    assert.deepEqual((await call('projectSkills',{path:target,key:'design-audit',options:{enable:false}})).paused,['design-audit'])
  }finally{close()}
})
