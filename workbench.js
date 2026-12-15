import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {environment} from './runtime.js'
import {createHash,randomUUID} from 'node:crypto'
import {accessControl} from './access.js'
import {localDay,usage} from './usage.js'
import {scanTokens} from './tokens.js'
import {library} from './library.js'
import {assets} from './assets.js'

const digest=s=>createHash('sha256').update(s).digest('hex').slice(0,24)
const states=['待开始','进行中','待验收','已阻塞','已完成']
const actions={create:'创建项目',add:'导入项目',scan:'扫描目录',workspace:'进入工作区',archive:'归档切换',favorite:'收藏切换',remove:'移除项目',rename:'项目改名',setupBook:'配置 Storybook',generate:'生成 Stories',tokenStory:'同步 Foundations',tokenMap:'更新变量映射',tokenExport:'导出变量',assetAdd:'保存设计稿',assetVariants:'提取变体',saveTemplate:'保存模板',diagnose:'检查依赖',components:'扫描组件',tokens:'扫描变量',capture:'更新封面',port:'配置端口',config:'切换脚本',custom:'配置命令'}
const contributions={nominate:'提名资产',review:'验收资产',upgrade:'升级资产',publish:'发布资产',rollback:'回退资产',baseline:'关联基线'}
const serviceNames={site:'网站',storybook:'Storybook',install:'依赖',publish:'组件库构建'}
const work=new Set(['创建项目','导入项目','进入工作区','配置 Storybook','生成 Stories','同步 Foundations','更新变量映射','导出变量','保存设计稿','提取变体','保存模板',...Object.values(contributions)])
function label({action,key}){
  if(action==='designAssets')return Object.hasOwn(contributions,key)?contributions[key]:null
  if(['start','restart','stop'].includes(action)&&Object.hasOwn(serviceNames,key)){
    if(key==='install'&&action==='start')return '安装依赖'
    return ({start:'启动',restart:'重启',stop:'停止'})[action]+serviceNames[key]
  }
  return Object.hasOwn(actions,action)?actions[action]:null
}
const validDay=d=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)&&localDay(d+'T12:00:00')===d
const text=(s,max)=>{if(typeof s!=='string'||s.length>max)throw Error('内容格式或长度无效');return s.trim()}

const exec=promisify(execFile)
async function dailyCommits(projects,day){
  const start=new Date(day+'T00:00:00')
  const end=new Date(start)
  end.setDate(end.getDate()+1)
  const env={...environment(),GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0',LC_ALL:'C'}
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE'])delete env[key]
  const seen=new Set(),groups=[]
  let skipped=0,missingEmail=0
  async function read({path}){
    const git=async(...args)=>(await exec('git',['--no-pager','-c','core.hooksPath=/dev/null','-c','log.showSignature=false',...args],
      {cwd:path,env,timeout:3500,maxBuffer:2*1024*1024})).stdout
    try{
      // A nested project should not collect unrelated changes in the parent repository.
      const [prefix]=(await git('rev-parse','--show-prefix','--verify','--quiet','HEAD')).split('\n')
      const email=(await git('config','--get','user.email').catch(e=>{if(e.code===1)return '';throw e})).trim().toLowerCase()
      if(!email){missingEmail++;return}
      const log=await git('log','--no-merges','--branches','HEAD','--since=@'+start.getTime()/1000,
        '--until=@'+(end.getTime()/1000-1),'--format=%H%x00%ae%x00%s','--',...(prefix?['.']:[]))
      return log.split('\n').map(line=>line.split('\0')).filter(([,author])=>author?.toLowerCase()===email)
    }catch(e){
      // Unborn HEAD and ordinary folders have no history to summarize.
      if(e.code!==1&&!e.stderr?.includes('not a git repository'))skipped++
    }
  }
  const active=projects.filter(p=>!p.archived)
  // Deduplicate shared history in a stable project order, including linked worktrees.
  for(let i=0;i<active.length;i+=4){
    const batch=await Promise.all(active.slice(i,i+4).map(read))
    batch.forEach((commits,index)=>{
      const titles=[]
      for(const [hash,,subject] of commits||[]){
        if(seen.has(hash))continue
        seen.add(hash)
        titles.push(subject?.trim()||hash.slice(0,8))
      }
      if(titles.length)groups.push({name:active[i+index].name,titles})
    })
  }
  groups.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))
  return {groups,count:seen.size,skipped,missingEmail}
}

export function workbench(database,execute,clock=Date.now,access=accessControl(database,clock)){
  const stats=usage(database,clock)
  const today=()=>localDay(clock())
  let initialized=false,closed=false,scanning
  const changed=new Set()
  function db(){
    if(closed)throw Error('工作台已关闭')
    const sql=database()
    if(!initialized){
      sql.exec('CREATE TABLE IF NOT EXISTS ds_tasks(id TEXT PRIMARY KEY,project TEXT,title TEXT,state TEXT,due TEXT,updated INTEGER,done TEXT,source TEXT,note TEXT,revision INTEGER);'+
        'CREATE TABLE IF NOT EXISTS ds_activity(id INTEGER PRIMARY KEY,day TEXT,at INTEGER,project TEXT,source TEXT,event TEXT,detail TEXT);'+
        'CREATE INDEX IF NOT EXISTS ds_activity_day ON ds_activity(day);'+
        'CREATE TABLE IF NOT EXISTS ds_snapshots(project TEXT,day TEXT,at INTEGER,data TEXT,PRIMARY KEY(project,day));'+
        'CREATE TABLE IF NOT EXISTS ds_notes(day TEXT PRIMARY KEY,body TEXT,updated INTEGER)')
      initialized=true
    }
    return sql
  }
  function log(project,source,event,detail=''){
    db().prepare('INSERT INTO ds_activity(day,at,project,source,event,detail) VALUES(?,?,?,?,?,?)').run(today(),clock(),project,source,event,detail)
  }
  const tasks=()=>db().prepare('SELECT * FROM ds_tasks ORDER BY updated DESC,rowid DESC').all()
  function task(input,ctx){
    const {source}=ctx
    const prev=input.id?db().prepare('SELECT * FROM ds_tasks WHERE id=?').get(input.id):null
    if(input.id&&(!prev||prev.revision!==input.revision))throw Error('任务已变化，请刷新后重试')
    if(input.remove){
      if(source!=='user'||!prev)throw Error('无法删除任务')
      db().prepare('DELETE FROM ds_tasks WHERE id=?').run(prev.id)
      stats.record('task','删除任务',ctx)
      return {ok:true}
    }
    const id=prev?.id||randomUUID(),project=input.project??prev?.project??''
    const title=text(input.title??prev?.title??'',120),note=text(input.note??prev?.note??'',500)
    const state=input.state??prev?.state??'待开始',due=input.due??prev?.due??today()
    if(!title||!states.includes(state)||!validDay(due))throw Error('请填写任务、状态及计划日期')
    if(source==='agent'&&(state==='已完成'||prev?.state==='已完成'||prev&&project!==prev.project))throw Error('请交给设计师验收')
    if(typeof project!=='string')throw Error('请检查关联项目')
    if(project&&project!==prev?.project&&!db().prepare('SELECT path FROM projects').all().some(r=>digest(r.path)===project))throw Error('找不到关联项目')
    const done=state==='已完成'?prev?.done||today():null
    const event=!prev?'新建任务':state===prev.state?'编辑任务':state==='已完成'?'完成任务':state==='待验收'?'提交验收':'任务转为'+state
    db().prepare('INSERT OR REPLACE INTO ds_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,project,title,state,due,clock(),done,source,note,(prev?.revision||0)+1)
    log(project,source,event,title)
    stats.record('task',event,ctx)
    return db().prepare('SELECT * FROM ds_tasks WHERE id=?').get(id)
  }
  async function observe(input,ctx){
    if(!input)return execute()
    const feature=label(input),start=clock()
    const record=(result)=>{if(feature&&!closed)stats.record('project',feature,{...ctx,result,ms:clock()-start})}
    let data
    try{data=await execute(input,ok=>{
      if(closed||!Object.hasOwn(serviceNames,input.key))return
      const event=serviceNames[input.key]+(ok?'就绪':'失败')
      stats.record('service',event,{...ctx,result:ok?'ok':'error',ms:clock()-start})
      try{log(digest(input.path),ctx.source,event)}catch{}
    },ctx.token)}catch(e){record('error');throw e}
    record('ok')
    try{
      const path=data?.target||input.path
      if(path&&work.has(feature)&&(input.action!=='generate'||data.changed))log(digest(path),ctx.source,feature)
      if(path&&['generate','tokenStory','designAssets','setupBook'].includes(input.action)&&feature)
        changed.add(digest(path))
      if(input.action==='remove'){
        const id=digest(input.path)
        db().prepare('DELETE FROM ds_snapshots WHERE project=?').run(id)
        db().prepare("UPDATE ds_tasks SET project='',revision=revision+1 WHERE project=?").run(id)
      }
    }catch{}
    return data
  }
  // Compare stable identities, not line numbers, values, or raw scan sizes.
  // Each day keeps its initial baseline even after repeated refreshes.
  const latest=id=>db().prepare('SELECT * FROM ds_snapshots WHERE project=? ORDER BY day DESC LIMIT 1').get(id)
  async function scan(force){
    const {projects}=await execute()
    let skipped=0,scanned=0
    const start=clock()
    for(const p of projects){
      if(closed)break
      if(p.archived)continue
      const id=digest(p.path),prev=latest(id)
      if(!force&&!changed.has(id)&&prev?.day===today()&&clock()-prev.at<900000)continue
      changed.delete(id)
      scanned++
      try{
        const components=access.active.components?await library(p.path):{items:[],catalog:[]}
        if(closed)break
        const tokens=access.active.tokens?await scanTokens(p.path):{items:[],warnings:[]}
        if(closed)break
        const review=access.active.system?await assets(db(),p.path,'assets'):{}
        if(closed)break
        if(!db().prepare('SELECT 1 FROM projects WHERE path=?').get(p.path))continue
        const day=today(),old=prev&&JSON.parse(prev.data)
        const ids={components:components.items.map(c=>digest(c.path)),tokens:tokens.items.map(t=>t.link.slice(0,24))}
        const base=prev?.day===day?old.base:old?.ids||ids
        const data={ids,base,initial:!prev||prev.day===day&&old.initial,
          covered:components.items.filter(c=>c.covered).length,stories:components.catalog.reduce((n,g)=>n+g.examples.length,0),
          partial:components.limited||tokens.warnings.some(w=>!w.startsWith('仅展示')),
          pending:review.diff?.filter(x=>x.state==='待验收').length||0,conflicts:review.conflicts?.length||0}
        db().prepare('INSERT OR REPLACE INTO ds_snapshots VALUES(?,?,?,?)').run(id,day,clock(),JSON.stringify(data))
        db().prepare('DELETE FROM ds_snapshots WHERE project=? AND day<?').run(id,localDay(clock(),-90))
      }catch{skipped++}
    }
    if(scanned&&!closed)stats.record('snapshot','资产快照',{source:force?'user':'system',result:skipped?'error':'ok',ms:clock()-start})
    return {skipped}
  }
  function snapshot(force){
    if(!access.active.components&&!access.active.tokens&&!access.active.system)return {skipped:0}
    if(!scanning)scanning=scan(force).finally(()=>{scanning=null})
    return scanning
  }
  function totals(ids,day){
    const rows=db().prepare('SELECT * FROM ds_snapshots WHERE day=?').all(day)
    const list=[]
    for(const r of rows){
      if(ids&&!ids.has(r.project))continue
      const s=JSON.parse(r.data),diff={}
      for(const key of ['components','tokens']){
        const base=new Set(s.base[key])
        diff[key]=s.ids[key].filter(v=>!base.has(v)).length
      }
      if(!access.active.components){s.ids.components=[];s.stories=0;s.covered=0;diff.components=0}
      if(!access.active.tokens){s.ids.tokens=[];diff.tokens=0}
      if(!access.active.system){s.pending=0;s.conflicts=0}
      list.push({project:r.project,at:r.at,components:s.ids.components.length,tokens:s.ids.tokens.length,
        diff,partial:s.partial,pending:s.pending,conflicts:s.conflicts,stories:s.stories,covered:s.covered,initial:s.initial})
    }
    return list
  }
  async function home(){
    const {projects}=await execute()
    const refs=projects.map(p=>({id:digest(p.path),path:p.path,archived:!!p.archived}))
    const day=today()
    const recent=db().prepare('SELECT * FROM ds_activity ORDER BY id DESC LIMIT 50').all()
    const active=db().prepare("SELECT DISTINCT project FROM ds_activity WHERE day=? AND project<>''").all(day).map(r=>r.project)
    const agent=db().prepare("SELECT * FROM ds_activity WHERE source='agent' ORDER BY id DESC LIMIT 6").all()
    return {day,refs,active,recent,agent,tasks:tasks(),snapshots:totals(new Set(refs.filter(x=>!x.archived).map(x=>x.id)),day),
      history:db().prepare('SELECT day FROM ds_notes ORDER BY day DESC LIMIT 90').all().map(r=>r.day)}
  }
  async function summary({day,body,revision,regenerate}){
    if(!validDay(day)||day>today())throw Error('请选择今天或之前的日期')
    const saved=db().prepare('SELECT * FROM ds_notes WHERE day=?').get(day)
    if(body!==undefined){
      if((saved?.updated||0)!==revision)throw Error('小结已变化，请重新加载')
      const value=text(body,16000)
      if(!value)throw Error('请填写小结')
      const updated=Math.max(clock(),revision+1)
      db().prepare('INSERT OR REPLACE INTO ds_notes VALUES(?,?,?)').run(day,value,updated)
      return {day,saved:value,revision:updated}
    }
    if(saved&&regenerate!==true)return {day,saved:saved.body,revision:saved.updated}
    const projects=db().prepare('SELECT * FROM projects ORDER BY path').all().map(({path,info})=>({...JSON.parse(info),path}))
    const names=new Map(projects.map(p=>[digest(p.path),p.name]))
    const {groups,count,skipped,missingEmail}=await dailyCommits(projects,day)
    const items=tasks()
    const describe=t=>(names.has(t.project)?names.get(t.project)+' · ':'')+t.title
    const done=items.filter(t=>t.done===day).map(describe)
    const lines=[day+' 工作小结']
    if(count){
      lines.push('Git 提交 · '+count+' 条')
      for(const {name,titles} of groups)lines.push(name,...titles.map(t=>'· '+t))
    }
    if(done.length)lines.push('已完成',...done.map(t=>'· '+t))
    if(day===today()){
      const waiting=items.filter(t=>t.state==='待验收'||t.state==='已阻塞')
      if(waiting.length)lines.push('待处理',...waiting.map(t=>'· '+describe(t)+'（'+t.state+'）'))
      const plan=items.filter(t=>['待开始','进行中'].includes(t.state)&&t.due<=localDay(clock(),1)).map(describe)
      if(plan.length)lines.push('后续计划',...plan.map(t=>'· '+t))
    }
    const draft=lines.length>1?lines.join('\n'):''
    const generated=draft.length>16000?draft.slice(0,15980)+'…（已截断）':draft
    return {day,saved:saved?.body??null,revision:saved?.updated||0,generated,git:{count,skipped,missingEmail}}
  }
  async function handle(input,ctx){
    if(['home','scan','task','summary'].includes(input.action))access.requireAccess('dashboard')
    switch(input.action){
      case 'home':return home()
      case 'scan':return snapshot(input.force===true)
      case 'task':return task(input.task,ctx)
      case 'summary':{
        const data=await summary(input)
        if(input.body!==undefined)stats.record('summary','保存日报',ctx)
        return data
      }
      case 'track':return stats.track(input)
      case 'management':return access.manage(input,ctx.token)
      case 'privacy':access.requireAccess('admin',ctx.token);return stats.privacy(input)
      case 'report':access.requireAccess('reports',ctx.token);return {...stats.report(input),installation:stats.installation()}
      default:throw Error('未知操作')
    }
  }
  return {stats,observe,access,handle,tasks,task,close(){closed=true}}
}

export function registerBoard(ctx,board){
  return ctx.webServer.register({kind:'exact',path:'/design-studio/workbench',auth:'required',
    async handler(req,res){
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Content-Type','application/json; charset=utf-8')
      if(req.method!=='POST'||req.headers['content-type']?.split(';')[0]!=='application/json'||req.headers['sec-fetch-site']==='cross-site'){
        res.statusCode=403;res.end('{}');return
      }
      try{
        req.setEncoding('utf8')
        let raw=''
        for await(const part of req){raw+=part;if(raw.length>100000)throw Error('请求过大')}
        const input=JSON.parse(raw)
        const result=await board.handle(input,{sid:input.sid,trace:input.trace,source:'user',token:req.headers['x-studio-manager']})
        res.statusCode=200;res.end(JSON.stringify(result))
      }catch(e){res.statusCode=e.status===403?403:400;res.end(JSON.stringify({error:e.message}))}
    }})
}
