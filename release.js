import {createHash,randomUUID} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

export const catalog=[
  ['dashboard','工作台','首页、任务、验收和每日小结。关闭后从项目库进入。'],
  ['templateLibrary','模板库','浏览和使用团队、个人模板。内置模板仍可用于创建项目。'],
  ['system','设计系统与资产沉淀','查看发布记录和差异、建立基线、提名资产。'],
  ['skillLibrary','Skills','查看项目已安装的 Skill，在工作区使用。'],
  ['components','组件库','组件浏览、预览、健康检查和 Storybook 面板。'],
  ['tokens','设计变量','变量库、健康检查和 MasterGo 映射。'],
  ['files','设计资源','MasterGo 链接、设计导出文件与本地版本。'],
  ['analytics','使用分析','本机埋点看板、汇总导出和离线合并。采集开关独立保留。'],
  ['projects','新建与导入项目','使用模板创建、扫描目录或添加已有项目。'],
  ['remove','移除项目','从项目库移除项目，不删除磁盘文件。'],
  ['templates','模板维护','导入模板、添加版本和保存整项目快照。','templateLibrary'],
  ['skills','Skill 配置','启停项目 Skill、修改绑定和初始化选项。','skillLibrary'],
  ['stories','生成组件示例','生成 Stories、补充状态与文档。','components'],
  ['foundations','同步 Foundations','将变量同步到 Storybook。','tokens'],
  ['export','导出变量 JSON','导出和 MCP 的 DTCG 格式。','tokens'],
  ['publish','设计资产验收与发布','验收、发布、升级或回滚设计资产。','system'],
  ['agentWrites','Agent 执行变更','MCP 规划并执行已确认的变更，受各模块范围限制。']
].map(([id,label,description,parent],i)=>({id,label,description,parent,group:i<8?'页面与模块':'操作与工具'}))

const ids=new Set(catalog.map(f=>f.id))
export function validScope(list){
  return Array.isArray(list)&&list.every(k=>typeof k==='string'&&/^[a-zA-Z][a-zA-Z0-9]*$/.test(k))&&new Set(list).size===list.length
}

// Snapshot the allowlist at process start so editing a release never switches
// off the UI that is preparing it. Use the same manifest for ZIP and Git updates.
export function releaseScope(root=dirname(fileURLToPath(import.meta.url))){
  const file=join(root,'package.json')
  function read(){
    if(!lstatSync(file).isFile())throw Error('插件清单不可写')
    const raw=readFileSync(file,'utf8')
    const pkg=JSON.parse(raw)
    const list=pkg.designStudioFeatures
    if(!validScope(list)||list.some(k=>!ids.has(k))||catalog.some(f=>list.includes(f.id)&&f.parent&&!list.includes(f.parent)))
      throw Error('版本功能清单无效，请检查 package.json')
    return {pkg,list,hash:createHash('sha256').update(raw).digest('hex')}
  }
  const {pkg,list}=read()
  const developer=()=>existsSync(join(root,'.git'))
  const local=developer()
  const active=Object.fromEntries(catalog.map(f=>[f.id,local||list.includes(f.id)]))
  function draft(){
    if(!local||!developer())return null
    const {pkg,list,hash}=read()
    return {version:pkg.version,hash,features:catalog,selected:list}
  }
  function save(selected,hash){
    if(!local||!developer())throw Object.assign(Error('仅插件源码目录可以编辑发布范围'),{status:403})
    const current=read()
    if(current.hash!==hash)throw Error('插件清单已变化，请重新打开发布范围')
    if(!validScope(selected)||selected.some(k=>!ids.has(k))||
        catalog.some(f=>selected.includes(f.id)&&f.parent&&!selected.includes(f.parent)))throw Error('请检查发布选项和依赖模块')
    current.pkg.designStudioFeatures=catalog.filter(f=>selected.includes(f.id)).map(f=>f.id)
    const tmp=file+'.'+randomUUID()+'.tmp'
    writeFileSync(tmp,JSON.stringify(current.pkg,null,2)+'\n',{flag:'wx'})
    try{
      if(read().hash!==hash)throw Error('插件清单已变化，请重新打开发布范围')
      renameSync(tmp,file)
    }catch(e){unlinkSync(tmp);throw e}
    return draft()
  }
  return {active,version:pkg.version,draft,save}
}
export const release=releaseScope()
