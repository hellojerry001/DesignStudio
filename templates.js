import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, basename, isAbsolute, relative } from 'node:path'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, lstat, writeFile, appendFile, readdir } from 'node:fs/promises'
import { environment } from './runtime.js'

const execute=promisify(execFile)
const ignored=/^(?:node_modules|\.git|\.svn|\.DS_Store|\.cache|\.next|\.nuxt|coverage|storybook-static|\.ssh|\.aws|\.npmrc|\.netrc|\.env(?!\.example$|\.sample$).*|.*\.(?:log|pem|key|p12|pfx)|id_rsa.*|id_ed25519.*)$/i

async function snapshot(from,to,existing=false){
  let bytes=0,count=0
  const options={recursive:true,force:false,errorOnExist:true,filter:async path=>{
    if(path!==from&&ignored.test(basename(path)))return false
    const stat=await lstat(path)
    if(stat.isDirectory())return true
    if(!stat.isFile())return false
    bytes+=stat.size
    if(++count>30000||bytes>512*1024*1024)throw Error('模板超过 3 万个文件或 512 MB，请精简后重试。')
    return true
  }}
  if(!existing)return cp(from,to,options)
  for(const entry of await readdir(from))await cp(join(from,entry),join(to,entry),options)
}

async function checkout(source,ref,to){
  if(!isAbsolute(source)&&!/^git@[\w.-]+:[\w./-]+$/.test(source)){
    let url
    try{url=new URL(source)}catch{throw Error('请填写 Git HTTPS、SSH 地址或本地仓库绝对路径。')}
    if(!['https:','ssh:'].includes(url.protocol)||url.password||url.search||url.hash||url.username&&url.username!=='git')throw Error('请使用不含凭据的 HTTPS 或 SSH 地址。')
  }
  if(ref&&!/^[\w][\w./-]*$/.test(ref))throw Error('分支或标签格式无效。')
  const env={...environment(),GIT_TERMINAL_PROMPT:'0',GIT_SSH_COMMAND:'ssh -o BatchMode=yes'}
  try{
    await execute('git',['-c','core.hooksPath=/dev/null','clone','--depth','1','--no-local',...(ref?['--branch',ref]:[]),'--',source,to],{env,timeout:90000})
    return (await execute('git',['-C',to,'rev-parse','HEAD'],{env})).stdout.trim()
  }catch{throw Error('Git 导入失败，请检查地址、分支、网络和本机 Git 权限。')}
}

async function bindings(root,meta){
  for(const [key,label] of [['components','组件库'],['tokens','设计变量'],['skill','Skill']]){
    const path=meta[key]
    if(!path)continue
    if(isAbsolute(path)||path.split('/').includes('..')||/[\r\n]/.test(path))throw Error(label+' 请填写模板内相对路径')
    const stat=await lstat(join(root,path)).catch(()=>null)
    if(!stat||key==='skill'&&!stat.isDirectory())throw Error(label+' 路径不存在：'+path)
    if(key==='skill'&&!await lstat(join(root,path,'SKILL.md')).then(s=>s.isFile(),()=>false))throw Error('Skill 目录必须包含 SKILL.md')
  }
}

async function initializeZmi(path,name){
  const file=join(path,'zmi.config.js')
  const config=await readFile(file,'utf8').catch(()=>null)
  if(!config||(!config.includes('__PB_PORT__')&&!config.includes('DSH_ZMI_PORT')))return
  const {portStart}=JSON.parse(await readFile(join(path,'.pb-scaffold.json'),'utf8'))
  if(!Number.isInteger(portStart)||portStart<1024||portStart>65535)throw Error('脚手架起始端口无效')
  const port='Number(process.env.DSH_ZMI_PORT || '+portStart+')'
  let output=config.replaceAll('__PB_PORT__',port).replaceAll('__PB_SLUG__',name)
  // The H5 preset reads Vite server options separately from devServer.
  output=output.replace(/^(\s*appId\s*:\s*)['"][\w-]+['"]/m,(_,prefix)=>prefix+JSON.stringify(name))
  if(config.includes('@zto/zmi-presets-h5')&&!config.includes('chainVite')){
    output=output.replace('defineConfig({','defineConfig({\n  chainVite: () => ({ server: { port: '+port+', strictPort: true } }),')
  }
  await writeFile(file,output)
  const publish=join(path,'publish.json')
  const content=await readFile(publish,'utf8').catch(()=>null)
  if(content){
    const data=JSON.parse(content.replaceAll('__PB_SLUG__',name))
    if(typeof data.appKey==='string')data.appKey=name
    await writeFile(publish,JSON.stringify(data,null,2)+'\n')
  }
  const lock=join(path,'package-lock.json')
  const raw=await readFile(lock,'utf8').catch(()=>null)
  if(raw){
    const pkg=JSON.parse(raw)
    pkg.name=name
    if(pkg.packages?.[''])pkg.packages[''].name=name
    await writeFile(lock,JSON.stringify(pkg,null,2)+'\n')
  }
}

export function templateStore(db,directory,inspect){
  db.exec('CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY, family TEXT, version TEXT, info TEXT, UNIQUE(family,version))')
  const base=join(directory,'templates')
  const rows=()=>db.prepare('SELECT info FROM templates ORDER BY rowid DESC').all().map(r=>{
    const t=JSON.parse(r.info)
    return {...t,zmi:existsSync(join(base,t.id,'.pb-scaffold.json'))}
  })
  const get=id=>{
    const row=db.prepare('SELECT info FROM templates WHERE id=?').get(id)
    if(!row)throw Error('模板版本不存在')
    return JSON.parse(row.info)
  }
  async function add(input){
    const {name,version,source,kind,ref='',scope,device,description='',components='',tokens='',skill='',cover=''}=input
    if(!name?.trim()||name.length>80||!version?.trim()||version.length>48||!source||!['local','git','project'].includes(kind)||!['team','personal'].includes(scope)||!['pc','mobile'].includes(device))throw Error('请填写模板名称、来源和版本。')
    if(cover&&(!/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(cover)||cover.length>240000))throw Error('封面格式或大小不符合要求。')
    const family=input.family?get(input.family).family:randomUUID()
    if(rows().some(t=>t.family===family&&t.version===version.trim()))throw Error('版本号已存在，请更换。')
    const id=randomUUID()
    await mkdir(base,{recursive:true,mode:0o700})
    const work=await mkdtemp(join(base,'.stage-'))
    const dest=join(base,id)
    try{
      let path,commit
      if(kind==='git'){
        path=join(work,'repo')
        commit=await checkout(source,ref,path)
      }else{
        if(!isAbsolute(source))throw Error('请选择本地文件夹。')
        path=await realpath(source)
        if(!relative(path,await realpath(base)).startsWith('..'))throw Error('请勿选择包含模板库的上级目录。')
        if(kind==='project'&&!db.prepare('SELECT 1 FROM projects WHERE path=?').get(path))throw Error('请选择已有项目')
      }
      await snapshot(path,dest)
      const info=await inspect(dest)
      if(!info)throw Error('模板根目录需要包含可运行的 package.json 或 index.html。')
      const meta={id,family,version:version.trim(),name:name.trim(),source,kind,ref,commit,scope,device,description,components,tokens,skill,cover,install:info.install,story:info.story}
      await bindings(dest,meta)
      db.prepare('INSERT INTO templates VALUES (?,?,?,?)').run(id,family,meta.version,JSON.stringify(meta))
      return meta
    }catch(e){
      await rm(dest,{recursive:true,force:true})
      throw e
    }finally{await rm(work,{recursive:true,force:true})}
  }
  async function create(root,name,id){
    if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))throw Error('项目名称格式无效')
    const meta=get(id)
    const path=join(root,name)
    await mkdir(path)
    try{
      await snapshot(join(base,meta.id),path,true)
      await initializeZmi(path,name)
      const {components,tokens,skill}=meta
      let bound=skill
      if(skill&&!/^\.agents\/skills\/[^/]+$/.test(skill)){
        bound='.agents/skills/'+basename(skill)
        if(bound.startsWith(skill+'/')||skill==='.')throw Error('请选择独立 Skill 目录')
        await cp(join(path,skill),join(path,bound),{recursive:true,errorOnExist:true,force:false})
      }
      if(components||tokens||bound)await appendFile(join(path,'AGENTS.md'),['\n## 模板资源',components&&'优先复用组件库 '+components,tokens&&'优先复用设计变量 '+tokens,bound&&'开发时参考 '+bound+'/SKILL.md',''].filter(Boolean).join('\n')+'\n')
      const manifest=join(path,'package.json')
      if(await lstat(manifest).catch(()=>null)){
        const pkg=JSON.parse(await readFile(manifest,'utf8'))
        pkg.name=name
        await writeFile(manifest,JSON.stringify(pkg,null,2)+'\n')
      }
      return path
    }catch(e){await rm(path,{recursive:true,force:true});throw e}
  }
  return {rows,get,add,create}
}
