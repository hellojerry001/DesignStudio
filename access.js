import {release} from './release.js'
import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'

const derive=promisify(scrypt)
const hash=(password,salt)=>derive(password,salt,64,{N:131072,r:8,p:1,maxmem:192*1024*1024})
const ttl=15*60*1000

// The policy governs plugin operations, not direct filesystem access by the OS user.
const features=[
  ['reports','查看和导出本机统计','在设置中查看使用分析、下载 CSV 和汇总 JSON。',false],
  ['agentReports','Agent 读取统计','允许桌面 MCP 查询本机使用汇总。',false],
  ['files','设计资源','查看 MasterGo 关联信息、导入文件和保存版本。',true],
].map(([id,label,description,enabled])=>({id,label,description,enabled}))
const defaults=Object.fromEntries(features.map(f=>[f.id,f.enabled]))
const deny=message=>{throw Object.assign(Error(message),{status:403})}
const rowKey='management.v1'

function permission({action,key}){
  switch(action){
    case 'create':case 'add':case 'scan':return 'projects'
    case 'remove':return 'remove'
    case 'saveTemplate':return 'templates'
    case 'projectSkills':case 'templateSkills':return key?'skills':action==='projectSkills'?'skillLibrary':'skills'
    case 'assets':case 'assetAdd':case 'assetVariants':return 'files'
    case 'generate':return 'stories'
    case 'tokenStory':return 'foundations'
    case 'templates':return 'templateLibrary'
    case 'skills':return 'skillLibrary'
    case 'components':case 'storyPreview':case 'setupBook':return 'components'
    case 'tokens':case 'tokenMap':return 'tokens'
    case 'systems':return 'system'
    case 'start':case 'restart':return key==='publish'?'components':null
    case 'tokenExport':return 'export'
    case 'designAssets':return ['review','publish','upgrade','rollback'].includes(key)?'publish':'system'
  }
}

export function accessControl(database,clock=Date.now,scope=release){
  let session,checking=false,failures=0,retryAt=0
  function read(){
    const db=database()
    // A read-only MCP connection can also open a legacy project registry.
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get())return null
    const row=db.prepare('SELECT value FROM settings WHERE key=?').get(rowKey)
    if(!row)return null
    const config=JSON.parse(row.value)
    if(!config?.hash||!config.salt||!config.policy||!Number.isSafeInteger(config.revision))throw Error('管理配置无效')
    return config
  }
  function authorized(config,token){
    return !!(session&&session.token===token&&session.salt===config?.salt&&clock()<session.expires)
  }
  const {active}=scope
  function requireAccess(feature,token){
    // Version gates always win, including for an authenticated local manager.
    const gate=['reports','agentReports'].includes(feature)?'analytics':feature
    if(gate!=='admin'&&active[gate]!==true)deny('当前版本未开放此功能')
    if(feature!=='admin'&&!Object.hasOwn(defaults,feature))return
    const config=read()
    if(!config||authorized(config,token)||config.policy[feature]===true)return
    deny('此操作需要管理者授权')
  }
  function project(input,token){
    const feature=permission(input)
    if(feature)requireAccess(feature,token)
    if(input.action==='create'&&input.templateId)requireAccess('templateLibrary',token)
  }
  function available(name){
    if((name.startsWith('plan_')||name==='apply_change')&&!active.agentWrites)return false
    if(name==='plan_create_project')return active.projects&&active.templateLibrary
    const key={get_usage_report:'analytics',list_tasks:'dashboard',plan_task:'dashboard',
      list_templates:'templateLibrary',list_skills:'skillLibrary',list_design_files:'files',
      asset_changes:'system',list_releases:'system',plan_nomination:'system',
      search_components:'components',preview_story:'components',component_health:'components',
      search_tokens:'tokens',audit_tokens:'tokens',plan_story:'stories',plan_foundations:'foundations'}[name]
    return !key||active[key]
  }
  function tool(name,args){
    if(!available(name))deny('当前版本未开放此工具')
    if(name==='get_usage_report')requireAccess('agentReports')
    if(name==='search_tokens'&&args.format==='dtcg')requireAccess('export')
  }
  function status(token){
    const config=read()
    const manager=authorized(config,token)
    return {role:manager?'manager':config?'member':'personal',revision:config?.revision||0,
      active,version:scope.version,policy:config?.policy||defaults,
      ...(manager?{features,expires:session.expires,draft:scope.draft()}:{})}
  }
  function save(config,next){
    const db=database()
    const value=JSON.stringify({...next,revision:(config?.revision||0)+1})
    const result=config?db.prepare('UPDATE settings SET value=? WHERE key=? AND value=?').run(value,rowKey,JSON.stringify(config)):
      db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)').run(rowKey,value)
    if(!result.changes)throw Error('管理配置已变化，请重新加载')
  }
  async function manage(input,token){
    const {operation,password,previous,policy}=input
    if(operation==='status')return status(token)
    if(operation==='lock'){
      if(session?.token===token)session=null
      return status()
    }
    const config=read()
    if(operation==='save'||operation==='password'){
      if(!authorized(config,token))deny('请重新解锁管理中心')
      if(input.revision!==config.revision)throw Error('权限已变化，请刷新后重试')
    }
    if(operation==='release'){
      if(!authorized(config,token))deny('请重新解锁管理中心')
      scope.save(input.selected,input.hash)
      return status(token)
    }
    if(operation==='save'){
      if(!policy||Object.keys(policy).length!==features.length||features.some(f=>typeof policy[f.id]!=='boolean'))
        throw Error('权限选项不完整')
      save(config,{...config,policy})
      return status(token)
    }
    if(!['setup','login','password'].includes(operation))throw Error('管理操作无效')
    if((operation==='setup')!==!config)deny('管理状态已变化，请刷新')
    if(checking||clock()<retryAt)deny('请稍后重试，连续输错 5 次需等待 1 分钟')
    if(typeof password!=='string'||password.length>256||operation!=='login'&&password.trim().length<10)
      throw Error('管理密码需为 10 至 256 个字符')
    checking=true
    try{
      if(config){
        const current=operation==='login'?password:previous
        if(typeof current!=='string'||current.length>256||
           !timingSafeEqual(await hash(current,config.salt),Buffer.from(config.hash,'hex'))){
          if(++failures>=5){retryAt=clock()+60000;failures=0}
          deny('管理密码不正确')
        }
      }
      let salt=config?.salt
      if(operation!=='login'){
        salt=randomBytes(16).toString('hex')
        const digest=await hash(password,salt)
        if(config&&!authorized(config,token))deny('请重新解锁管理中心')
        save(config,{salt,hash:digest.toString('hex'),policy:config?.policy||defaults})
      }else if(read()?.salt!==salt)deny('密码已更改，请重新登录')
      failures=0
      session={salt,token:randomBytes(32).toString('hex'),expires:clock()+ttl}
      return {...status(session.token),token:session.token}
    }finally{checking=false}
  }
  return {manage,requireAccess,project,tool,available,active}
}
