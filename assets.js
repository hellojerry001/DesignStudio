import {join,dirname,posix} from 'node:path'
import {readFile,writeFile,readdir,lstat,mkdir,realpath,unlink,rename} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import postcss from 'postcss'

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stat=p=>lstat(p).catch(e=>{if(e.code!=='ENOENT')throw e})
const changes=(old,next)=>[...new Set([...Object.keys(old),...Object.keys(next)])].filter(k=>old[k]!==next[k])
const kind=k=>k.endsWith('.css')?'变量':k.includes('.stories.')?'Story':'组件'
function tables(db){
  db.exec('CREATE TABLE IF NOT EXISTS ds_base(path TEXT PRIMARY KEY,value TEXT);CREATE TABLE IF NOT EXISTS ds_releases(system TEXT,v INTEGER,value TEXT,PRIMARY KEY(system,v))')
}
const base=(db,path)=>JSON.parse(db.prepare('SELECT value FROM ds_base WHERE path=?').get(path)?.value||'null')
const save=(db,path,b)=>db.prepare('INSERT OR REPLACE INTO ds_base VALUES(?,?)').run(path,JSON.stringify(b))
function latest(db,system){
  const r=db.prepare('SELECT value FROM ds_releases WHERE system=? ORDER BY v DESC LIMIT 1').get(system)
  return r?JSON.parse(r.value):{system,v:0,files:{},original:{}}
}
export function systems(db){
  tables(db)
  return db.prepare('SELECT value FROM ds_releases ORDER BY rowid DESC').all().map(row=>{
    const {system,label,v,date,source,note,paths}=JSON.parse(row.value)
    return {system,label,v,date,source,note,paths}
  })
}
function allowed(k){
  if(!/^[\w./-]+$/.test(k)||k.split('/').some(p=>!p||p.startsWith('.')))return false
  if(/(^|\/)(views?|screens?|pages?|router|store|api|mock|business|features|dist|node_modules|storybook-static)(\/|$)/i.test(k))return false
  return /^(?:(?:src\/)?(?:components|ui|shared\/components)\/.+\.(?:vue|jsx?|tsx?|mjs|css)|(?:src\/)?(?:styles\/|tokens\/)?[\w.-]*tokens?[\w.-]*\.css|src\/[\w-]+\.css|button\.js|(?:(?:src\/)?stories\/(?:[\w-]+\/)*)?[\w.-]+\.stories\.[jt]sx?)$/i.test(k)&&!k.endsWith('DesignStudioTokens.stories.js')
}
function cssTokens(text){
  try{
    const ast=postcss.parse(text)
    let count=0,bad=false
    ast.walk(n=>{
      if(n.type==='comment')return
      if(n.type==='decl'&&n.prop.startsWith('--'))count++
      else if(n.type==='rule'&&/^(:root|\.dark|\[data-theme=[^\]]+\])$/.test(n.selector))return
      else if(n.type!=='atrule'||n.name!=='theme')bad=true
    })
    return !bad&&count>0
  }catch{return false}
}
async function scan(path){
  if(await realpath(path)!==path)throw Error('项目路径已变化')
  const files={}
  let bytes=0,count=0
  async function walk(dir){
    for(const f of await readdir(join(path,dir),{withFileTypes:true})){
      if(++count>30000)throw Error('文件数量过多，无法建立完整基线')
      const k=posix.join(dir,f.name)
      if(f.name.startsWith('.')||/^(node_modules|dist|build|coverage|vendor|storybook-static)$/.test(f.name))continue
      if(f.isDirectory()){await walk(k);continue}
      if(!f.isFile()||!allowed(k))continue
      const file=join(path,k)
      if((await lstat(file)).size>512000)continue
      const value=await readFile(file,'utf8')
      if(k.endsWith('.css')&&!cssTokens(value))continue
      if((bytes+=value.length)>8000000)throw Error('设计资产超出 8 MB，请精简后再试')
      files[k]=value
    }
  }
  await walk('')
  return files
}
async function current(root,k){
  if(!allowed(k))throw Error('路径不属于设计资产')
  let p=root
  for(const part of k.split('/')){
    p=join(p,part)
    const s=await stat(p)
    if(!s)return
    if(s.isSymbolicLink())throw Error('禁止写入软链接 '+k)
  }
  return readFile(p,'utf8')
}
async function replace(root,k,from,to){
  const p=join(root,k)
  if(await current(root,k)!==from)throw Error('文件已变化：'+k)
  if(to===undefined)return unlink(p)
  await mkdir(dirname(p),{recursive:true})
  if(from===undefined)return writeFile(p,to,{flag:'wx'})
  const temp=p+'.'+randomUUID()
  await writeFile(temp,to,{flag:'wx'})
  await rename(temp,p)
}
async function patch(path,steps,commit){
  const done=[]
  try{
    for(const step of steps){await replace(path,...step);done.push(step)}
    commit()
  }catch(e){
    for(const [k,a,b] of done.reverse())await replace(path,k,b,a)
    throw e
  }
}
export async function initializeAssets(db,path,system,label,inherit=true){
  tables(db)
  const files=await scan(path)
  const release=latest(db,system)
  const steps=[],conflicts=[]
  if(inherit)for(const k of Object.keys(release.files)){
    const actual=await current(path,k),value=release.files[k]
    if(actual===value)continue
    if(actual!==undefined&&actual!==release.original[k]){conflicts.push(k);continue}
    steps.push([k,actual,value])
    files[k]=value
  }
  if(conflicts.length)throw Error('模板资产冲突，未覆盖：'+conflicts.join('、'))
  await patch(path,steps,()=>save(db,path,{system,label,files,v:inherit?release.v:0,reviews:{}}))
  return steps.map(([k])=>k)
}
function validate(files){
  for(const [k,text] of Object.entries(files)){
    if(/(?:PRIVATE KEY-----|(?:password|secret|api[_-]?key)\s*[:=]\s*['"][^'"]+['"]|import\.meta\.env|process\.env)/i.test(text))throw Error('可能含私有配置：'+k)
    for(const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)){
      const ref=m[1]
      if(/^(?:vue|react|react-dom|storybook|@storybook\/[\w-]+)(?:\/|$)/.test(ref))continue
      const dest=posix.join(dirname(k),ref)
      if(!ref.startsWith('.')||!['','.js','.mjs','.ts','.vue','.jsx','.tsx','/index.js','/index.ts'].some(ext=>Object.hasOwn(files,dest+ext)))throw Error(k+' 依赖未纳入发布包：'+ref)
    }
  }
}
const locks=new Set()
export async function assets(db,path,op,opts={}){
  tables(db)
  if(locks.has(path))throw Error('资产操作进行中')
  locks.add(path)
  try{
    if(op==='baseline'){
      if(base(db,path))throw Error('已有基线')
      await initializeAssets(db,path,opts.system,opts.label,false)
    }
    const b=base(db,path)
    if(!b)return {untracked:true}
    const live=await scan(path)
    const r=latest(db,b.system)
    const available=Object.keys(live).filter(k=>live[k]===b.files[k]&&!(k in r.files))
    const tracked=b.nominate||[]
    const diff=[...new Set([...changes(b.files,live),...tracked.filter(k=>available.includes(k))])].map(k=>{
      const hash=digest([k,b.files[k],live[k]])
      const review=b.reviews[k]
      return {k,hash,kind:kind(k),state:review?.hash===hash?review.state:'待验收',change:live[k]===b.files[k]?'已有':!(k in live)?'删除':!(k in b.files)?'新增':'修改'}
    })
    if(op==='nominate'){
      if(!available.includes(opts.k))throw Error('请刷新资产列表')
      b.nominate=[...new Set([...tracked,opts.k])]
      save(db,path,b)
    }else if(op==='review'){
      const d=diff.find(x=>x.k===opts.k&&x.hash===opts.hash)
      if(!d||!['待验收','项目专属','通过'].includes(opts.state))throw Error('文件已变化，请刷新')
      b.reviews[d.k]={state:opts.state,hash:d.hash}
      save(db,path,b)
    }else if(op==='publish'){
      if(r.v!==b.v||opts.v!==b.v)throw Error('请先升级至最新版本')
      const chosen=diff.filter(d=>d.state==='通过'&&opts.hashes?.includes(d.hash))
      if(!chosen.length||chosen.length!==opts.hashes.length)throw Error('请重新检查已验收文件')
      const files={...r.files},original={...r.original},paths=chosen.map(d=>d.k)
      for(const k of paths){
        if(await current(path,k)!==live[k])throw Error('文件内容或类型已变化，无法发布：'+k)
        if(k in live){
          if(!(k in original))original[k]=b.files[k]??null
          files[k]=live[k];b.files[k]=live[k]
        }else{
          if(!(k in files)||original[k]!==null)throw Error('不能删除脚手架自带文件：'+k)
          delete files[k];delete b.files[k]
        }
        b.nominate=tracked.filter(v=>!paths.includes(v))
        delete b.reviews[k]
      }
      validate(files)
      const release={system:b.system,label:b.label,source:path.split('/').pop(),date:Date.now(),note:String(opts.note||'').slice(0,200),v:++b.v,files,original,paths}
      delete b.undo
      db.exec('BEGIN IMMEDIATE')
      try{
        db.prepare('INSERT INTO ds_releases VALUES(?,?,?)').run(b.system,b.v,JSON.stringify(release))
        save(db,path,b);db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
    }else if(op==='upgrade'||op==='rollback'){
      if(op==='rollback'&&!b.undo)throw Error('无可回滚版本')
      if(op==='upgrade'&&(r.v===b.v||opts.v!==r.v))throw Error('版本已变化，请刷新')
      const next=op==='rollback'?b.undo:plan(db,b,r)
      const steps=changes(b.files,next.files).map(k=>[k,b.files[k],next.files[k]])
      for(const [k,a] of steps)if(await current(path,k)!==a)throw Error('本地改动冲突：'+k)
      if(op==='upgrade'&&latest(db,b.system).v!==r.v)throw Error('版本已变化，请刷新')
      const updated={...b,files:next.files,v:next.v,undo:op==='upgrade'?{v:b.v,files:b.files}:undefined}
      await patch(path,steps,()=>save(db,path,updated))
    }else if(op==='assets'){
      const next=plan(db,b,r)
      const incoming=changes(b.files,next.files)
      return {available:available.filter(k=>!tracked.includes(k)),label:b.label,v:b.v,latest:r.v,undo:b.undo?.v,diff,incoming,conflicts:incoming.filter(k=>live[k]!==b.files[k])}
    }else if(op==='compare'){
      if(!allowed(opts.k))throw Error('无效路径')
      return {before:b.files[opts.k],after:live[opts.k]}
    }else throw Error('无效操作')
    return {ok:true}
  }finally{locks.delete(path)}
}
function plan(db,b,r){
  const files={...b.files}
  if(b.v!==r.v){
    const prev=JSON.parse(db.prepare('SELECT value FROM ds_releases WHERE system=? AND v=?').get(b.system,b.v)?.value||'{}')
    for(const k of changes(prev.files||{},r.files)){
      if(k in r.files)files[k]=r.files[k]
      else delete files[k]
    }
  }
  return {files,v:r.v}
}
