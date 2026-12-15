import {execFileSync} from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtemp,realpath,rm,writeFile,appendFile,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {usage,localDay} from './usage.js'
import {workbench,registerBoard} from './workbench.js'
import {createStarter} from './starter.js'
import {projectService} from './projects.js'

function fixture(t){
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)')
  const service=projectService(()=>db,'')
  let now=new Date(2026,11,15,12).getTime()
  const clock=()=>now
  const b=workbench(()=>db,service.execute,clock)
  t.after(()=>{b.close();service.close();db.close()})
  const ctx={sid:randomUUID(),trace:randomUUID(),source:'user'}
  const handle=(action,args)=>b.handle({action,...args},ctx)
  return {db,b,ctx,handle,clock,next:(days=1)=>{now+=days*86400000}}
}
test('usage is local, deduplicates visible visits, clamps time and drops free text',t=>{
  const {b,db,ctx}=fixture(t)
  const u=b.stats
  const event=(type,feature,rest)=>u.track({...ctx,type,feature,...rest,path:'PrivateProject',note:'secret'})
  event('view','工作台')
  event('leave','工作台',{ms:-5})
  event('show','继续工作')
  event('show','继续工作')
  event('click','继续开发',{block:'继续工作'})
  event('click','继续开发',{block:'继续工作'})
  event('interaction','工作区已打开',{trace:randomUUID()})
  assert.throws(()=>event('click','secret',{block:'我的任务'}))
  assert.throws(()=>event('view','secret'))
  assert.throws(()=>event('open','插件',{sid:'secret'}))
  assert.deepEqual(u.report().funnels.继续开发.map(s=>s.count),[1,1,0])
  event('interaction','工作区已打开')
  const report=u.report()
  assert.deepEqual(report.funnels.继续开发.map(s=>s.count),[1,1,1])
  assert.deepEqual(report.modules.find(m=>m.name==='继续工作'),{name:'继续工作',shown:1,clicked:1})
  assert.equal(report.times.工作台,0)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ds_usage').all()),/PrivateProject|secret/)
  assert.ok(!JSON.stringify(report).includes(ctx.sid))
  assert.throws(()=>u.report({from:'2026-02-30'}))
})
test('opt-out persists, retention and clear affect only usage',async t=>{
  const {b,db,ctx,handle,next,clock}=fixture(t)
  const u=b.stats
  await handle('home')
  await handle('task',{task:{title:'我的任务'}})
  u.record('project','进入工作区',ctx)
  assert.equal(u.privacy().count,2)
  next(7)
  assert.equal(u.privacy({retention:7,enabled:true}).count,0)
  u.record('project','进入工作区',ctx)
  u.privacy({enabled:false,retention:7})
  usage(()=>db,clock).record('mcp','list_projects',{source:'agent'})
  assert.equal(u.privacy().count,1)
  assert.equal(u.privacy({clear:true}).count,0)
  assert.equal((await handle('home')).tasks.length,1)
})
test('tasks protect designer approval, preserve saved notes and reject stale edits',async t=>{
  const {b,ctx,handle,next}=fixture(t)
  const {day}=await handle('home')
  const draft=await handle('task',{task:{title:'表单',state:'进行中'}})
  const agent={...ctx,source:'agent'}
  assert.throws(()=>b.task({...draft,state:'已完成'},agent))
  const review=b.task({...draft,state:'待验收',note:'请验收'},agent)
  assert.throws(()=>b.task({...draft,state:'进行中'},ctx))
  const done=b.task({...review,state:'已完成'},ctx)
  assert.equal(done.done,day)
  const initial=await handle('summary',{day})
  assert.match(initial.generated,/表单/)
  const updated=await handle('summary',{day,body:'个人备注',revision:0})
  await assert.rejects(handle('summary',{day,body:'覆盖',revision:0}))
  assert.ok(updated.revision)
  next()
  assert.equal((await handle('summary',{day})).saved,'个人备注')
  assert.deepEqual((await handle('home')).history,[day])
  assert.equal((await handle('home')).agent[0].event,'提交验收')
  assert.doesNotMatch(JSON.stringify(b.stats.report()),/表单|个人备注|请验收/)
  b.task({...done,remove:true},ctx)
  assert.equal(b.tasks().length,0)
})
test('first scan is a baseline, later refresh uses identities and does not double count',async t=>{
  const {db,handle,next,clock}=fixture(t)
  const root=await realpath(await mkdtemp(join(tmpdir(),'ds-board-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path=await createStarter(root,'starter','pc')
  await handle('home')
  db.prepare('INSERT INTO projects VALUES(?,?)').run(path,JSON.stringify({path,name:'starter'}))
  async function refresh(){
    assert.equal((await handle('scan',{force:true})).skipped,0)
    return (await handle('home')).snapshots[0]
  }
  const baseline=await refresh()
  assert.equal(baseline.tokens,3)
  assert.equal(baseline.components,1)
  assert.deepEqual(baseline.diff,{components:0,tokens:0})
  await mkdir(join(path,'src/components'),{recursive:true})
  await writeFile(join(path,'src/components/Extra.vue'),'<template><b>ok</b></template>')
  await appendFile(join(path,'tokens.css'),'\n:root{--size:1px}')
  for(let i=0;i<2;i++)assert.deepEqual((await refresh()).diff,{components:1,tokens:1})
  next()
  assert.equal((await refresh()).diff.tokens,0)
  await writeFile(join(path,'tokens.css'),':root{--size:3px;--gap:2px}')
  assert.equal((await refresh()).diff.tokens,1)
  assert.equal((await handle('home')).day,localDay(clock()))
})
test('workbench endpoint requires authentication, JSON POST and same-site access',async t=>{
  const {b}=fixture(t)
  const route=registerBoard({webServer:{register:r=>r}},b)
  assert.equal(route.auth,'required')
  for(const [method,content,site,expected] of [['GET','application/json','',403],['POST','text/plain','',403],['POST','application/json','cross-site',403],['POST','application/json','same-origin',200]]){
    const res={setHeader(){},end(){}}
    await route.handler({method,headers:{'content-type':content,'sec-fetch-site':site},setEncoding(){},async *[Symbol.asyncIterator](){yield '{"action":"home"}'}},res)
    assert.equal(res.statusCode,expected)
  }
})

test('daily notes group personal commits on local branches by project and local day, without modifying saved text',async t=>{
  const {db,handle,b}=fixture(t)
  const {day}=await handle('home')
  const root=await realpath(await mkdtemp(join(tmpdir(),'ds-git-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const add=(path,name,archived=false)=>db.prepare('INSERT INTO projects VALUES(?,?)').run(path,JSON.stringify({path,name,archived}))
  const git=(path,...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',...args],{cwd:path,encoding:'utf8',env})
  const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Designer',GIT_COMMITTER_NAME:'Designer',GIT_COMMITTER_EMAIL:'me@example.test'}
  async function init(name,archived=false){
    const path=join(root,name)
    await mkdir(path)
    add(path,name,archived)
    git(path,'init','-q')
    git(path,'config','user.email','me@example.test')
    return path
  }
  function commit(path,title,time,email='me@example.test'){
    env.GIT_AUTHOR_EMAIL=email
    env.GIT_AUTHOR_DATE=env.GIT_COMMITTER_DATE=new Date(time).toISOString()
    git(path,'commit','-qm',title,'-m','private body','--allow-empty')
  }
  const a=await init('项目 A')
  commit(a,'昨天的工作','2026-12-14T23:59:59')
  commit(a,'调整卡片间距',day+'T00:00:00')
  git(a,'branch','shared')
  git(a,'checkout','-qb','design')
  commit(a,'修复图标位置',day+'T12:10:00')
  git(a,'checkout','-q','shared')
  commit(a,'其他人的工作',day+'T13:00:00','someone@example.test')
  commit(a,'今天最后一条',day+'T23:59:59')
  commit(a,'次日工作','2026-12-16T00:00:00')
  const other=await init('项目 B')
  commit(other,'更新样式',day+'T17:30:00')
  commit(await init('已归档',true),'历史项目',day+'T09:00:00')
  const noEmail=await init('未配置')
  commit(noEmail,'缺失邮箱',day+'T09:00:00')
  git(noEmail,'config','user.email','')
  await init('空仓库')
  add(root,'普通目录')
  add(join(root,'missing'),'失效项目')
  await handle('task',{task:{title:'完成体验验收',state:'已完成'}})
  const initial=await handle('summary',{day})
  assert.deepEqual(initial.git,{count:4,missingEmail:1,skipped:1})
  assert.match(initial.generated,/项目 A[\s\S]*调整卡片间距/)
  assert.match(initial.generated,/修复图标位置/)
  assert.match(initial.generated,/今天最后一条/)
  assert.match(initial.generated,/项目 B\n· 更新样式/)
  assert.match(initial.generated,/完成体验验收/)
  assert.doesNotMatch(initial.generated,/昨天|次日|其他人|历史项目|缺失邮箱|private body|example.test/)
  assert.equal(initial.generated.match(/调整卡片间距/g).length,1)
  assert.match((await handle('summary',{day:'2026-12-14'})).generated,/昨天的工作/)
  await handle('summary',{day,revision:0,body:'已手动修改'})
  commit(other,'完善表单',day+'T18:00:00')
  assert.equal((await handle('summary',{day})).saved,'已手动修改')
  const fresh=await handle('summary',{day,regenerate:true})
  assert.match(fresh.generated,/完善表单/)
  assert.equal(fresh.saved,'已手动修改')
  assert.doesNotMatch(JSON.stringify(b.stats.report()),/完善表单|更新样式|example.test/)
})
