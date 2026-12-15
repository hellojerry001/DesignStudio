import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'

const {version}=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'))
export function localDay(time=Date.now(),delta=0){
  const d=new Date(time)
  d.setDate(d.getDate()+delta)
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}

// The browser can report only these combinations. Never persist arbitrary
// properties, labels, paths, task text, prompts, error messages or URLs.
const blocks={
  概览:['新建项目','活跃项目','今日任务','新增组件','新增变量','待验收'],
  继续工作:['项目库','项目详情','继续开发','网站预览','Storybook','启动网站','启动组件库','新建项目'],
  我的任务:['新建任务','筛选任务','编辑任务','项目详情','更新状态','删除任务','任务翻页'],
  待我处理:['验收通过','继续修改','资产沉淀','查看项目','处理阻塞'],
  设计资产:['刷新快照','组件库','设计变量','资产沉淀'],
  工作动态:['查看项目','切换来源'],
  每日小结:['选择日期','重新生成','保存小结','复制小结','查看历史'],
}
const pages=['工作台','项目库','模板库','设计系统','Skills','设置','概览','组件库','设计变量','设计资源','资产沉淀','项目设置','使用分析','数据与隐私','插件更新','项目详情']
const other=['工作区已打开','工作区打开失败','组件预览','查看源码','查看变量','搜索组件','搜索变量','切换尺寸','新建项目','切换模板','复制成功','复制失败','查看文档','打开网站','打开组件库','检查更新','安装更新']
export const uuid=v=>typeof v==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v)
const clampMs=ms=>Number.isFinite(ms)?Math.max(0,Math.min(Math.round(ms),86400000)):0
export function usage(database,clock=Date.now){
  let initialized=false,lastPrune=''
  function store(){
    const db=database()
    if(!initialized){
      db.exec("CREATE TABLE IF NOT EXISTS ds_usage(id INTEGER PRIMARY KEY,day TEXT,at INTEGER,version TEXT,sid TEXT,trace TEXT,source TEXT,type TEXT,feature TEXT,result TEXT,ms INTEGER); CREATE INDEX IF NOT EXISTS ds_usage_day ON ds_usage(day)")
      initialized=true
    }
    return db
  }
  function preferences(){
    const db=store()
    const row=db.prepare("SELECT value FROM settings WHERE key='usage'").get()
    const prefs=row?JSON.parse(row.value):{enabled:true,retention:90}
    const today=localDay(clock())
    if(lastPrune!==today){
      db.prepare('DELETE FROM ds_usage WHERE day<?').run(localDay(clock(),1-prefs.retention))
      lastPrune=today
    }
    return prefs
  }
  function privacy(input={}){
    const db=store()
    if(input.clear===true)db.exec("DELETE FROM ds_usage;DELETE FROM settings WHERE key='usage_export_id'")
    if(input.enabled!==undefined){
      if(typeof input.enabled!=='boolean'||![7,30,90,180,365].includes(input.retention))throw Error('统计设置无效')
      db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('usage',?)").run(JSON.stringify({enabled:input.enabled,retention:input.retention}))
      lastPrune=''
    }
    return {...preferences(),count:db.prepare('SELECT count(*) n FROM ds_usage').get().n}
  }
  function record(type,feature,{source='user',sid,trace,ms,result='ok'}={}){
    // Recording is best effort. A telemetry failure must not turn a successful
    // project operation into a failed response and a duplicate retry.
    try{
      if(!preferences().enabled)return
      const now=clock()
      store().prepare('INSERT INTO ds_usage(day,at,version,sid,trace,source,type,feature,result,ms) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(localDay(now),now,version,uuid(sid)?sid:null,uuid(trace)?trace:null,source,type,feature,result,clampMs(ms))
    }catch{}
  }
  function track({type,feature,block,sid,trace,ms}){
    if(!uuid(sid)||!uuid(trace))throw Error('无效会话')
    const events={open:['插件'],view:pages,leave:pages,show:Object.keys(blocks),interaction:other}
    if(type==='click'&&Object.hasOwn(blocks,block)&&blocks[block].includes(feature)){
      record(type,block+'/'+feature,{sid,trace})
    }else if(Object.hasOwn(events,type)&&events[type].includes(feature)){
      record(type,feature,{sid,trace,ms:type==='leave'?ms:0})
    }else throw Error('未定义的事件')
    return {ok:true}
  }
  function report({days=7,release='',from,to}={}){
    const prefs=preferences(),db=store()
    if(release&&(typeof release!=='string'||!/^\d+\.\d+\.\d+$/.test(release)))throw Error('版本格式无效')
    if(![7,30,90,180,365].includes(days))throw Error('统计周期无效')
    const end=localDay(clock()),min=localDay(clock(),1-prefs.retention)
    const start=from||localDay(clock(),1-days),finish=to||end
    if(![start,finish].every(d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&localDay(d+'T12:00:00')===d)||start>finish||finish>end)throw Error('日期范围无效')
    const since=start<min?min:start
    if(since>finish)throw Error('该时段已超过保留期')
    const rows=db.prepare('SELECT * FROM ds_usage WHERE day BETWEEN ? AND ? ORDER BY id').all(since,finish)
    const versions={},features=new Map(),trend={},funnels={},first={},views={},times={}
    const modules=Object.fromEntries(Object.keys(blocks).map(k=>[k,{shown:new Set(),clicked:new Set()}]))
    for(let d=since;d<=finish;d=localDay(d+'T12:00:00',1))trend[d]={user:0,agent:0,system:0}
    const sessions=new Set(),used=new Set(),active=new Set()
    let errors=0,mcp=0,actions=0
    for(const r of rows){
      const v=versions[r.version]??={actions:0,errors:0,mcp:0}
      const action=['click','interaction','project','task','mcp','summary','service','snapshot'].includes(r.type)
      if(action)v.actions++
      if(r.result==='error')v.errors++
      if(r.type==='mcp')v.mcp++
      if(release&&r.version!==release)continue
      if(r.sid&&r.source==='user')sessions.add(r.sid)
      if(r.type==='view'){views[r.feature]=(views[r.feature]||0)+1;active.add(r.day)}
      if(r.type==='leave')times[r.feature]=(times[r.feature]||0)+r.ms
      if(r.type==='show'&&modules[r.feature])modules[r.feature].shown.add(r.trace)
      if(r.type==='click')modules[r.feature.split('/')[0]]?.clicked.add(r.trace)
      if(!action)continue
      if(r.result==='error')errors++
      if(r.type==='mcp')mcp++
      if(r.source==='user'){
        active.add(r.day)
        if(r.sid&&!used.has(r.sid)){
          used.add(r.sid)
          first[r.feature]=(first[r.feature]||0)+1
        }
      }
      actions++
      trend[r.day][r.source]++
      const key=r.source+'/'+r.type+'/'+r.feature
      if(!features.has(key))features.set(key,{source:r.source,type:r.type,name:r.feature,count:0,errors:0,ms:0})
      const f=features.get(key)
      f.count++
      f.ms+=r.ms
      if(r.result==='error')f.errors++
    }
    const selected=rows.filter(r=>!release||r.version===release)
    // Ordered stages within a single visit. Never combine unrelated visits.
    for(const [name,steps] of Object.entries({
      继续开发:['show:继续工作','click:继续工作/继续开发','interaction:工作区已打开'],
      复制小结:['show:每日小结','click:每日小结/复制小结','interaction:复制成功'],
      项目创建:['click:概览/新建项目','project:创建项目','project:安装依赖','service:依赖就绪']
    })){
      const traces=new Map(),counts=steps.map(()=>0)
      for(const r of selected){
        if(!r.trace||r.result!=='ok'||r.source!=='user')continue
        const i=traces.get(r.trace)||0
        if(r.type+':'+r.feature===steps[i]){counts[i]++;traces.set(r.trace,i+1)}
      }
      funnels[name]=steps.map((s,i)=>({stage:s.split(/[:/]/).pop(),count:counts[i]}))
    }
    return {enabled:prefs.enabled,since,finish,release,versions,activeDays:active.size,sessions:sessions.size,actions,mcp,errors,
      trend,views,times,first,funnels,features:[...features.values()].sort((a,b)=>b.count-a.count),
      modules:Object.entries(modules).map(([name,m])=>({name,shown:m.shown.size,clicked:[...m.clicked].filter(id=>m.shown.has(id)).length}))}
  }
  function installation(){
    const db=store()
    const key=db.prepare("SELECT value FROM settings WHERE key='usage_export_id'").get()
    if(key)return key.value
    const id=randomUUID()
    db.prepare("INSERT INTO settings(key,value) VALUES ('usage_export_id',?)").run(id)
    return id
  }
  return {record,privacy,report,track,installation}
}
