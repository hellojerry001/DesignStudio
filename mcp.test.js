import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mkdtemp,realpath,mkdir,rm,readFile,writeFile,access} from 'node:fs/promises'
import {setTimeout as wait} from 'node:timers/promises'
import {registerFolder} from './storage.js'
import {templateStore} from './templates.js'
import {inspect} from './projects.js'
import {createStarter} from './starter.js'

async function connect(t,home,mode='--desktop'){
  const client=new Client({name:'studio-test',version:'1.0.0'})
  const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./mcp.js',import.meta.url)),mode],
    env:{DSH_HOME:home,PATH:process.env.PATH},stderr:'pipe'})
  t.after(()=>client.close())
  await client.connect(transport)
  return {
    client,
    async call(name,args={},error=false){
      const r=await client.callTool({name,arguments:args})
      assert.equal(!!r.isError,error,name+' '+r.content[0].text.slice(0,160))
      return error?r.content[0].text:r.structuredContent
    }
  }
}

async function fixture(t){
  const home=await realpath(await mkdtemp(join(process.platform==="darwin"?"/private/tmp":tmpdir(),'dsm-')))
  const dir=join(home,'storages/design-studio')
  await mkdir(dir,{recursive:true,mode:0o700})
  const root=join(home,'projects')
  await mkdir(root)
  const src=await createStarter(home,'starter','pc')
  const db=new DatabaseSync(join(dir,'studio.db'))
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)")
  db.prepare("INSERT INTO settings VALUES ('folder',?)").run(root)
  const template=await templateStore(db,dir,inspect).add({kind:'local',source:src,name:'测试模板',scope:'team',device:'pc',version:'1.0.0'})
  db.close()
  const previous=process.env.DSH_HOME
  process.env.DSH_HOME=home
  const routes={}
  const close=registerFolder({webServer:{register(r){routes[r.path]=r.handler;return ()=>{}}}})
  if(previous===undefined)delete process.env.DSH_HOME
  else process.env.DSH_HOME=previous
  t.after(async()=>{close();await rm(home,{recursive:true,force:true})})
  const {call,client}=await connect(t,home)
  const apply=(ticket,error=false)=>call('apply_change',{ticket,confirmed:true},error)
  const plan=await call('plan_create_project',{templateId:template.id,name:'demo'})
  assert.equal((await call('list_projects')).total,0)
  const p=await apply(plan.ticket)
  return {home,call,client,apply,plan,project:p.id,path:p.path,routes}
}

test('stdio discovery, templates, isolated single-use tickets and read-only mode',async t=>{
  const {call,home,client,apply,plan,project}=await fixture(t)
  const tools=(await client.listTools()).tools
  assert.equal(tools.length,22)
  assert.equal(tools.filter(i=>!i.annotations.readOnlyHint).length,1)
  assert.match(await apply(plan.ticket,true),/确认码/)
  const {call:read,client:ro}=await connect(t,home,'--read-only')
  assert.equal((await ro.listTools()).tools.length,13)
  assert.equal((await read('list_projects')).items[0].jobs,null)
  assert.equal((await read('list_templates')).items[0].name,'测试模板')
  assert.equal((await read('search_tokens',{project,limit:1})).nextOffset,1)
  assert.equal((await read('list_design_files',{project})).total,0)
  const db=new DatabaseSync(join(home,'storages/design-studio/studio.db'),{readOnly:true})
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('token_links','studio_assets')").get().n,0)
  db.close()
  assert.equal((await read('search_components',{project})).summary.candidates,1)
  assert.equal((await call('list_skills',{project})).items.find(x=>x.id==='design-asset-review').enabled,true)
  await call('get_project',{project:'f'.repeat(24)},true)
  await call('get_project',{project,path:'/tmp'},true)
  await call('plan_service',{project,operation:'start',service:'publish'},true)
  await call('plan_story',{project,source:'../outside.js'},true)
  const another=await connect(t,home)
  const {ticket}=await call('plan_nomination',{project,source:'button.js'})
  await another.call('apply_change',{ticket,confirmed:true},true)
  await call('apply_change',{ticket,confirmed:false},true)
  await apply(ticket)
  assert.equal((await call('asset_changes',{project})).items[0].state,'待验收')
})

test('write preview rejects changed content and only generates selected component and Foundations',async t=>{
  const {call,apply,project,path}=await fixture(t)
  const before=await readFile(join(path,'Button.stories.js'),'utf8')
  await mkdir(join(path,'src/components'),{recursive:true})
  const source='src/components/Chip.vue'
  await writeFile(join(path,source),'<template><span>chip</span></template>')
  const {ticket}=await call('plan_story',{project,source})
  await writeFile(join(path,source),'<template><b>new</b></template>')
  assert.match(await apply(ticket,true),/变化/)
  const next=await call('plan_story',{project,source})
  assert.equal((await apply(next.ticket)).changed,1)
  await access(join(path,next.change.target))
  assert.equal(await readFile(join(path,'Button.stories.js'),'utf8'),before)
  const config=join(path,'.storybook/main.js')
  const original=await readFile(config,'utf8')
  const stale=await call('plan_foundations',{project})
  assert.equal(stale.change.overwrite,false)
  await assert.rejects(access(stale.change.target),{code:'ENOENT'})
  await writeFile(config,original.replace('../**','../stories/**'))
  assert.match(await apply(stale.ticket,true),/变化/)
  await assert.rejects(access(join(path,'stories')),{code:'ENOENT'})
  const foundations=await call('plan_foundations',{project})
  const target=await apply(foundations.ticket)
  assert.equal(target.file,foundations.change.target)
  assert.match(await readFile(target.file,'utf8'),/Design Studio Tokens/)
  assert.equal((await call('search_tokens',{project,format:'dtcg'})).items.brand.$type,'color')
  assert.equal((await call('list_releases')).total,0)
})

test('services started by MCP are visible to authenticated UI and stoppable by MCP',async t=>{
  const {call,project,path,apply,routes}=await fixture(t)
  const manifest=join(path,'package.json')
  const pkg=JSON.parse(await readFile(manifest,'utf8'))
  const initial=await call('plan_service',{operation:'start',project,service:'site'})
  pkg.scripts.dev='node local.js'
  await writeFile(manifest,JSON.stringify(pkg))
  assert.match(await apply(initial.ticket,true),/变化/)
  await writeFile(join(path,'local.js'),"import http from 'node:http';http.createServer((q,r)=>r.end('OK')).listen(0,'127.0.0.1',function(){console.log('http://127.0.0.1:'+this.address().port)})")
  const op=async operation=>apply((await call('plan_service',{operation,project,service:'site'})).ticket)
  await op('start')
  async function ui(){
    let data
    await routes['/design-studio/projects']({method:'GET'},{setHeader(){},end(body){data=JSON.parse(body)}})
    return data.projects[0].jobs.site
  }
  for(let i=0;i<80&&!(await ui()).url;i++)await wait(100)
  const status=await call('get_project',{project})
  assert.equal(status.jobs.site.url,(await ui()).url)
  assert.equal(await (await fetch(status.jobs.site.url)).text(),'OK')
  await op('stop')
  for(let i=0;i<50&&(await ui()).active;i++)await wait(100)
  assert.equal((await ui()).active,false)
})

test('agent plans are scoped to the task revision and cannot mark a task accepted',async t=>{
  const {call,project,apply}=await fixture(t)
  const plan=await call('plan_task',{project,state:'进行中',title:'Private draft'})
  assert.equal((await call('list_tasks',{project})).total,0)
  const {id,revision}=await apply(plan.ticket)
  const submit=await call('plan_task',{project,id,revision,state:'待验收',note:'Ready'})
  const stale=await call('plan_task',{project,id,revision,state:'已阻塞'})
  await apply(submit.ticket)
  await apply(stale.ticket,true)
  await call('plan_task',{project,id,revision:2,state:'已完成'},true)
  const result=await call('list_tasks',{project,state:'待验收'})
  assert.equal(result.items[0].note,'Ready')
  const stats=await call('get_usage_report')
  assert.ok(stats.mcp>=5)
  assert.doesNotMatch(JSON.stringify(stats),/Private draft|Ready|starter/)
})

test('manager role stays in the UI, HTTP and both MCP modes enforce the latest member permissions',async t=>{
  const {call,project,home,routes,path}=await fixture(t)
  const {call:offline}=await connect(t,home,'--read-only')
  async function post(input,token,endpoint='workbench',status=200){
    let data
    const res={setHeader(){},end(body){data=JSON.parse(body)}}
    await routes['/design-studio/'+endpoint]({method:'POST',headers:{'content-type':'application/json','x-studio-manager':token},
      setEncoding(){},async *[Symbol.asyncIterator](){yield JSON.stringify(input)}},res)
    assert.equal(res.statusCode,status,data.error)
    return data
  }
  const setup=await post({action:'management',operation:'setup',password:'temporary test password'})
  const {token,revision}=setup
  await post({action:'report',role:'manager',token},undefined,'workbench',403)
  await post({action:'privacy',clear:true},undefined,'workbench',403)
  await post({action:'report'},token)
  await post({action:'management',operation:'save',revision,policy:setup.policy},undefined,'workbench',403)
  await call('get_usage_report',{},true)
  const policy={...setup.policy,files:false,reports:true}
  await post({action:'management',operation:'save',revision,policy},token)
  await post({action:'report'})
  await post({action:'assets',path,token},undefined,'projects',403)
  await post({action:'assets',path},token,'projects')
  for(const client of [call,offline]){
    await client('list_design_files',{project},true)
    assert.ok((await client('search_tokens',{project})).total)
  }
  await post({action:'management',operation:'save',revision:revision+1,policy:{...policy,agentReports:true,files:true}},token)
  assert.ok((await call('get_usage_report')).mcp)
  assert.equal((await offline('list_design_files',{project})).total,0)
  await post({action:'management',operation:'lock'},token)
  await post({action:'privacy',clear:true},token,'workbench',403)
})
