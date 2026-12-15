import {accessControl} from './access.js'
import {workbench,registerBoard} from './workbench.js'
import {storyPreviews} from './story-previews.js'
import {assets,initializeAssets,systems} from './assets.js'
import {skills,applySkills} from './studio-skills.js'
import {designFiles} from './design-files.js'
import {scanTokens,tokenJSON,syncStory} from './tokens.js'
import {setup,library} from './library.js'
import { commandFor, parseCommand, dependencies, managerFor, diagnosis } from './commands.js'
import { covers } from './covers.js'
import { spawn } from 'node:child_process'
import { readdir, readFile, realpath, stat, appendFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { environment, defaultPort, freePort } from './runtime.js'
import { stripVTControlCharacters } from 'node:util'
import { templateStore } from './templates.js'
import { createStarter } from './starter.js'

async function file(path) {
  return stat(path).then(s=>s.isFile()).catch(()=>false)
}

export async function inspect(path) {
  const manifest=join(path,'package.json')
  let pkg={}
  if(await file(manifest)){
    if((await stat(manifest)).size>1048576) throw Error('package.json 过大')
    pkg=JSON.parse(await readFile(manifest,'utf8'))
  }
  const scripts=Object.keys(pkg.scripts||{}).filter(k=>/^[a-zA-Z0-9][\w:.-]*$/.test(k) && typeof pkg.scripts[k]==='string')
  const commands=['dev','start','serve','preview'].filter(k=>scripts.includes(k))
  if(await file(join(path,'dist/index.html'))) commands.push('@dist')
  if(await file(join(path,'index.html'))) commands.push('@root')
  const preferred=commands[0]
  commands.push(...scripts.filter(k=>k!=='storybook'&&!commands.includes(k)))
  const story=scripts.includes('storybook')
  if(!story&&!commands.length) return null
  const ports=Object.fromEntries(scripts.map(k=>[k,defaultPort(pkg.scripts[k])]).filter(([,v])=>v))
  let zmi=false
  if(pkg.scripts?.serve==='zmi serve'){
    const config=await readFile(join(path,'zmi.config.js'),'utf8').catch(()=>'')
    const match=config.match(/Number\(process\.env\.DSH_ZMI_PORT \|\| (\d+)\)/)
    if(match){ports.serve=Number(match[1]);zmi=true}
  }
  return {path,zmi,node18:zmi&&pkg.engines?.node==='18.16.0',manager:await managerFor(path,pkg),name:typeof pkg.name==='string'?pkg.name:basename(path),commands,command:preferred,story,ports,install:!!pkg.name||scripts.length>0}
}

export async function scan(root) {
  const items=[], queue=[[root,0]]
  let visited=0, skipped=0
  while(queue.length && visited++<400 && items.length<80){
    const [path,depth]=queue.shift()
    try{
      const item=await inspect(path)
      if(item) items.push(item)
      if(depth>=3) continue
      for(const entry of await readdir(path,{withFileTypes:true})){
        if(!entry.isDirectory()||entry.name.startsWith('.')||['node_modules','dist','build','coverage','storybook-static','vendor'].includes(entry.name)) continue
        if(queue.length>=400){skipped++;break}
        queue.push([join(path,entry.name),depth+1])
      }
    }catch{skipped++}
  }
  return {items,partial:!!queue.length||skipped>0}
}

function stop(job) {
  if(!job?.child?.pid) return
  job.stopping=true
  try{ process.kill(-job.child.pid,'SIGTERM') }catch{ job.child.kill() }
}

function launch(path,command,port,onReady,preferred,manager,custom,zmi,binDir,onResult) {
  const staticSite=['@dist','@root'].includes(command)
  const [bin,...args]=staticSite?['python3','-u','-m','http.server',String(port||0),'--bind','127.0.0.1','--directory',command==='@dist'?'dist':'.']:
    command==='@bookBuild'?['storybook','build']:commandFor(manager,command,custom,zmi?undefined:port)
  const publishing=['@bookBuild','build-storybook'].includes(command)
  const env=environment()
  if(binDir)env.PATH=binDir+':'+env.PATH
  if(zmi)env.DSH_ZMI_PORT=String(port)
  const executable=['vite','storybook'].includes(bin)?join(path,'node_modules','.bin',bin):bin
  const child=spawn(executable,args,{cwd:path,detached:true,stdio:['ignore','pipe','pipe'],env})
  const job={child,state:'loading',log:'',url:'',port,preferred}
  if(port&&preferred!==port)job.log='端口 '+preferred+' 已占用，改用 '+port+'。\n'
  function output(chunk){
    job.log=stripVTControlCharacters(job.log+chunk).slice(-5000)
    const match=job.log.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}\b/i)
    if(!publishing&&match&&!job.url&&command!=='@install'){
      job.url=match[0]
      onReady?.(job)
      onResult?.(true)
    }
    if(job.url && command!=='@install') job.state='ready'
  }
  child.stdout.on('data',output)
  child.stderr.on('data',output)
  child.on('error',err=>output('\n无法启动，请检查本机运行环境和项目目录。'+err.message))
  child.on('close',code=>{
    if(publishing&&code===0&&!job.stopping){
      const archive=join(path,'storybook-'+Date.now()+'.zip')
      const zip=spawn('/usr/bin/zip',['-qry',archive,'.'],{cwd:join(path,'storybook-static'),detached:true})
      job.child=zip
      zip.on('error',e=>output(e.message))
      zip.on('close',status=>{
        job.child=null
        job.completed=status===0&&!job.stopping
        job.state=job.completed||job.stopping?'idle':'error'
        if(job.completed)job.archive=archive
        if(!job.stopping)onResult?.(job.completed)
        output(job.completed?'\n已导出 '+archive:'\n未导出，请检查 storybook-static 目录。')
      })
      return
    }
    job.child=null
    job.completed=!job.stopping&&code===0
    job.state=job.stopping||code===0?'idle':'error'
    if(job.state==='error')job.reason=diagnosis(job.log)
    if(!job.url&&!job.stopping)onResult?.(command==='@install'&&job.completed)
    job.url=''
    job.log+='\n'+(job.stopping?'已停止':code===0?'执行完成':'执行失败，请检查依赖、端口和命令')
  })
  return job
}

// The desktop UI and MCP share the same project registry, running jobs and locks.
export function projectService(database,directory,images) {
  const access=accessControl(database)
  const jobs=new Map()
  const starting=new Set()
  let disposed=false
  const previews=storyPreviews(database)
  const table=()=>{
    const db=database()
    db.exec('CREATE TABLE IF NOT EXISTS projects(path TEXT PRIMARY KEY, info TEXT NOT NULL)')
    return db
  }
  async function execute(input,onResult,token){
    if(disposed)throw Error('插件已关闭')
    const db=table()
    const list=()=>{
      const ids=images?.ids()??new Map()
      return db.prepare('SELECT * FROM projects ORDER BY rowid DESC').all().map(row=>{
      const project=JSON.parse(row.info)
      project.cover=ids.get(row.path)
      project.jobs={}
      for(const key of ['site','storybook','install','publish']){
        const job=jobs.get(row.path+'/'+key)
        if(job) project.jobs[key]={state:job.state,archive:job.archive,log:job.log,reason:job.reason,url:job.url,active:!!job.child,completed:job.completed,capturing:job.capturing,coverError:job.coverError,port:job.port,preferred:job.preferred}
      }
      return project
      })
    }
    if(input===undefined)return {projects:list()}
    access.project(input,token)
    if(input.action==='create'&&!access.active.skills)input={...input,options:{...input.options,guidance:false}}
    const {action,path,key,command,name,type,workspaceId,options,port,template,templateId}=input
    if(action==='projectFolder')return {folder:db.prepare("SELECT value FROM settings WHERE key='folder'").get()?.value}
    if(action==='systems')return {versions:systems(db)}
    if(action==='templates'||action==='saveTemplate'){
      const store=templateStore(db,directory,inspect)
      if(action==='saveTemplate')await store.add(template)
      return {templates:store.rows()}
    }
    if(action==='templateSkills'){
      if(!['pc','mobile'].includes(templateId))templateStore(db,directory,inspect).get(templateId)
      return await skills(db,null,templateId,key,options?.enable)
    }
    let target
    if(action==='skills'){
      const installed=[]
      for(const p of list()){
        const dir=join(p.path,'.agents','skills')
        const entries=await readdir(dir,{withFileTypes:true}).catch(()=>[])
        for(const entry of entries){
          if(entry.isDirectory()&&await file(join(dir,entry.name,'SKILL.md')))
            installed.push({name:entry.name,project:p.name,path:p.path})
        }
      }
      return {installed}
    }
    if(['scan','add','create'].includes(action)){
      const folder=db.prepare("SELECT value FROM settings WHERE key='folder'").get()?.value
      if(!folder) throw Error('请先选择文件夹')
      const root=await realpath(folder)
      if(input.expectedRoot&&input.expectedRoot!==root)throw Error('项目目录已变化')
      if(action==='scan') return await scan(root)
      const store=action==='create'&&templateId?templateStore(db,directory,inspect):null
      target=store?await store.create(root,name,templateId):action==='create'?await createStarter(root,name,type,options):await realpath(path||root)
      if(relative(root,target).startsWith('..')) throw Error('请重新选择项目目录')
      if(store&&options?.storybook&&(await file(join(target,'.pb-scaffold.json')))&&!(await inspect(target))?.story)await setup(target)
      if(action==='create'){
        if(access.active.skills)await applySkills(db,target,templateId||type)
        if(options?.guidance!==false){
          for(const id of ['design-asset-review','design-asset-contribution','design-system-upgrade'])await skills(db,target,null,id,true)
          const guide=join(target,'AGENTS.md')
          if(!(await readFile(guide,'utf8').catch(()=>'')).includes('## Design Studio 资产验收')){
            await appendFile(guide,'\n## Design Studio 资产验收\n开发前检查现有组件与变量，优先复用。每次页面开发结束，按 .agents/skills/design-asset-review/SKILL.md 检查差异，列出组件、纯变量 CSS 和 Stories，标明业务专属内容。请设计师在资产沉淀中逐项验收，禁止自动发布。\n')
          }
        }
      }
      const item=await inspect(target)
      if(!item) throw Error('未找到 npm 脚本或 index.html，可尝试扫描子目录')
      if(store){
        const {id,name,version,components,tokens,skill}=store.get(templateId)
        item.template={id,name,version,components,tokens,skill}
      }
      if(action==='create'&&access.active.system){
        const source=store?.get(templateId)
        const inherited=await initializeAssets(db,target,source?.family||type,source?.name||(type==='pc'?'PC 端示例':'移动端示例'))
        if(access.active.foundations&&item.story&&inherited.some(k=>k.endsWith('.css'))){
          try{await syncStory(target,(await scanTokens(target)).items)}
          catch(e){item.foundationWarning=e.message}
        }
      }
      const used=new Set(list().map(p=>p.port))
      let port=8000
      while(used.has(port)) port++
      db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?)').run(target,JSON.stringify({...item,port,added:Date.now()}))
    }else{
      const row=db.prepare('SELECT info FROM projects WHERE path=?').get(path)
      if(!row) throw Error('项目不存在')
      if(action==='designAssets'){
        if(key==='baseline'){
          const t=templateStore(db,directory,inspect).rows().find(t=>t.id===(templateId||JSON.parse(row.info).template?.id))
          const id=t?.family||templateId
          if(!t&&!['pc','mobile'].includes(id))throw Error('请选择要关联的模板')
          return await assets(db,path,key,{system:id,label:t?.name||(id==='pc'?'PC 端示例':'移动端示例')})
        }
        return await assets(db,path,key,options)
      }
      if(action==='projectSkills')return await skills(db,path,null,key,options?.enable)
      if(['assets','assetAdd','assetVariants'].includes(action))return await designFiles(db,directory,path,action,options)
      const item=JSON.parse(row.info)
      if(starting.has(path))throw Error('正在切换服务，请稍后重试。')
      const id=path+'/'+key
      const active=k=>jobs.get(path+'/'+k)?.child
      const save=changes=>db.prepare('UPDATE projects SET info=? WHERE path=?').run(JSON.stringify({...item,...changes}),path)
      if(['tokens','tokenMap','tokenExport','tokenStory'].includes(action)){
        db.exec('CREATE TABLE IF NOT EXISTS token_links(project TEXT, token TEXT, variable TEXT, PRIMARY KEY(project,token))')
        const mapping=()=>Object.fromEntries(db.prepare('SELECT token,variable FROM token_links WHERE project=?').all(path).map(r=>[r.token,r.variable]))
        if(action==='tokenMap'){
          if(typeof key!=='string'||!key||key.length>500||typeof name!=='string'||name.length>250)throw Error('变量映射无效')
          if(name.trim())db.prepare('INSERT OR REPLACE INTO token_links VALUES(?,?,?)').run(path,key,name.trim())
          else db.prepare('DELETE FROM token_links WHERE project=? AND token=?').run(path,key)
          return {mapping:mapping()}
        }
        const data=await scanTokens(path)
        if(action==='tokenExport')return {json:tokenJSON(data.items,mapping())}
        if(action==='tokenStory'){
          if(!data.items.length)throw Error('没有可同步的设计变量')
          return await syncStory(path,data.items)
        }
        return {...data,mapping:mapping()}
      }
      if(action==='storyPreview')return await previews.get(path,key,jobs.get(path+'/storybook'))
      if(action==='components'||action==='generate'){
        const book=jobs.get(path+'/storybook')
        const result=await library(path,action,name,book?.child?book.url:undefined)
        previews.register(path,result,book,options?.refresh||action==='generate')
        return result
      }
      if(action==='setupBook'){
        if(await realpath(path)!==path)throw Error('项目路径已变化')
        if(['site','storybook','install','publish'].some(active))throw Error('请先停止项目任务')
        starting.add(path)
        try{
          await setup(path)
          const info=await inspect(path)
          save({story:true,install:true,commands:info.commands,ports:info.ports,manager:info.manager})
        }finally{starting.delete(path)}
      }else if(action==='diagnose')return await dependencies(path)
      else if(action==='custom'){
        if(active('site'))throw Error('请先停止网站')
        parseCommand(command)
        save({command:'@custom',custom:command.trim()})
      }
      else if(action==='refreshPorts'){
        const current=await inspect(path)
        if(!current)throw Error('项目不可用，请检查目录')
        db.prepare("UPDATE projects SET info=json_set(info,'$.ports',json(?),'$.manager',?) WHERE path=?").run(JSON.stringify(current.ports),current.manager,path)
      }
      else if(action==='workspace'&&typeof workspaceId==='string'&&workspaceId.length<=128) save({workspaceId,used:Date.now()})
      else if(action==='archive'){
        if(!item.archived&&['site','storybook','install','publish'].some(active)) throw Error('请先停止运行中的任务')
        save({archived:!item.archived})
      }
      else if(action==='favorite') save({favorite:!item.favorite})
      else if(action==='rename'&&typeof name==='string'&&name.trim()&&name.length<=80)save({name:name.trim()})
      else if(action==='capture'&&jobs.get(path+'/site')?.url)images.capture(path,jobs.get(path+'/site'))
      else if(action==='stop'&&['site','storybook','install','publish'].includes(key)) stop(jobs.get(id))
      else if(action==='remove'){
        if(['site','storybook','install','publish'].some(active)) throw Error('请先停止运行中的任务')
        db.prepare('DELETE FROM projects WHERE path=?').run(path)
        systems(db)
        db.prepare('DELETE FROM ds_base WHERE path=?').run(path)
        images.remove(path)
        previews.remove(path)
        for(const k of ['site','storybook','install','publish']) jobs.delete(path+'/'+k)
      }else if(action==='port'&&['site','storybook'].includes(key)){
        if(active(key))throw Error('请先停止服务')
        if(port!==null&&(!Number.isInteger(port)||port<1024||port>65535))throw Error('端口范围为 1024 至 65535')
        save({preferences:{...item.preferences,[key]:port}})
      }else if(action==='config' && item.commands.includes(command)){
        db.prepare('UPDATE projects SET info=? WHERE path=?').run(JSON.stringify({...item,command}),path)
      }else if((action==='start'||action==='restart'&&key!=='install') && ['site','storybook','install','publish'].includes(key)){
        if(input.expectedCommand&&key==='site'&&action!=='stop'&&input.expectedCommand!==item.command)throw Error('启动命令已改变')
        starting.add(path)
        try{
        const current=await inspect(path)
        if(!current||await realpath(path)!==path) throw Error('项目路径已改变')
        const cmd=key==='publish'&&current.story?(current.commands.includes('build-storybook')?'build-storybook':'@bookBuild'):key==='install'&&current.install?'@install':key==='storybook'&&current.story?'storybook':key==='site'&&(current.commands.includes(item.command)||item.command==='@custom'&&item.custom)?item.command:null
        if(!cmd) throw Error('命令已变化，请重新添加项目')
        if(action==='restart'&&active(key)){
          const previous=jobs.get(id)
          await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error('停止超时，请检查运行日志。')),6000)
            previous.child.once('close',()=>{clearTimeout(timer);resolve()})
            stop(previous)
          })
        }
        if(active(key)||active('publish')||active('install')||key==='install'&&(active('site')||active('storybook'))) throw Error('已有任务运行，请先停止')
        if(key==='publish'&&await stat(join(path,'storybook-static')).catch(()=>null)&&await realpath(join(path,'storybook-static'))!==join(path,'storybook-static'))throw Error('输出目录不能为软链接')
        const base=cmd==='@custom'?(item.custom.includes('{port}')?item.port:undefined):['@root','@dist'].includes(cmd)?item.port:current.ports[cmd]
        const preferred=base?item.preferences?.[key]??base:undefined
        const selected=preferred?await freePort(preferred,n=>Array.from(jobs.values()).some(j=>j.child&&j.port===n)):undefined
        if(disposed)throw Error('插件已关闭')
        let binDir
        if(current.node18 && ['serve','@install','storybook','build-storybook','@bookBuild'].includes(cmd)){
          binDir=join(directory,'node-v18.16.0-darwin-arm64','bin')
          if(!await file(join(binDir,'node'))) throw Error('此脚手架需要 Node 18.16.0，请检查 Design Studio 的独立运行环境。')
        }
        jobs.set(id,launch(path,cmd,selected,key==='site'?job=>images.capture(path,job):null,preferred,current.manager,item.custom,current.zmi&&cmd==='serve',binDir,onResult))
        save({ports:current.ports,manager:current.manager,used:Date.now()})
        }finally{starting.delete(path)}
      }else throw Error('操作无效')
    }
    return {projects:list(),target}
  }
  function close(){
    disposed=true
    previews.close()
    jobs.forEach(stop)
  }
  return {execute,close,access}
}

export function registerProjects(ctx,database,directory) {
  const images=covers(ctx,database)
  const service=projectService(database,directory,images)
  const board=workbench(database,service.execute,Date.now,service.access)
  const disposeBoard=registerBoard(ctx,board)
  const dispose=ctx.webServer.register({kind:'exact',path:'/design-studio/projects',auth:'required',
    async handler(req,res){
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Content-Type','application/json; charset=utf-8')
      const reply=(data,status=200)=>{res.statusCode=status;res.end(JSON.stringify(data))}
      try{
        if(req.method==='GET') return reply(await service.execute())
        if(req.method!=='POST'||req.headers['content-type']!=='application/json'||req.headers['sec-fetch-site']==='cross-site') return reply({},403)
        let body=''
        req.setEncoding('utf8')
        for await(const chunk of req){ body+=chunk;if(body.length>7100000)return reply({},413) }
        const input=JSON.parse(body)
        reply(await board.observe(input,{sid:input.sid,trace:input.trace,source:'user',token:req.headers['x-studio-manager']}))
      }catch(e){reply({error:e.code==='EEXIST'?'目录已存在，请换一个名称':e.message},e.status===403?403:400)}
    }
  })
  const cleanup=()=>service.close()
  process.on('exit',cleanup)
  function close(){
    board.close()
    disposeBoard()
    images.close()
    dispose()
    process.off('exit',cleanup)
    cleanup()
  }
  return Object.assign(close,{execute:service.execute,board})
}
