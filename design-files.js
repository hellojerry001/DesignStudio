import {library} from './library.js'
import {mkdir,writeFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
export function linkInfo(raw){
  const url=new URL(raw.trim().split(/\s/)[0])
  if(url.protocol!=='https:'||!/(^|\.)mastergo\.com$/.test(url.hostname)||url.username||url.password)throw Error('请输入 MasterGo 文件链接')
  const q=url.searchParams
  const file=q.get('file')||q.get('fileId')||url.pathname.match(/\/(?:file|design)\/(\d+)/)?.[1]
  const page=q.get('page_id')||q.get('pageId')
  const node=q.get('layer_id')||q.get('nodeId')
  if(!file||!/^\d+$/.test(file)||[node,page].some(v=>v&&!/^[\w:-]+$/.test(v)))throw Error('请复制包含文件 ID 的节点链接')
  return {file,page,node,url:url.href}
}
export function audit(html){
  const notes=[]
  const containers=html.match(/<(?:div|section|main|header|footer|article)\b[^>]*>/gi)||[]
  const missing=containers.filter(s=>!/(display\s*:\s*(?:inline-)?flex|\bclass=["'][^"']*\bflex\b)/i.test(s))
  if(missing.length)notes.push(missing.length+' 个容器未显式设置 Flex，请检查自动布局')
  if(/position\s*:\s*absolute|\bclass=["'][^"']*\babsolute\b/.test(html))notes.push('包含绝对定位，请验证缩放')
  if(/margin(?:-\w+)?\s*:/.test(html))notes.push('检查外边距能否改为 gap 或 padding')
  return notes
}
export function variants(name,states,code){
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const entries=[...new Set(['Default',...states])].slice(0,16)
  if(!code.trim()||!/^<\w/.test(code.trim()))throw Error('请先粘贴组件 HTML')
  return '<div data-type="component-set" data-name="'+esc(name)+'" style="display:flex;flex-direction:column;gap:16px">\n'+entries.map(s=>'<div data-type="component" data-name="'+esc(s)+'" data-variant-state="'+esc(s)+'" style="display:flex">'+code.replaceAll('{{state}}',()=>esc(s))+'</div>').join('\n')+'\n</div>'
}
export async function designFiles(db,directory,path,action,opts={}){
  if(await realpath(path)!==path)throw Error('项目路径已改变')
  db.exec('CREATE TABLE IF NOT EXISTS studio_assets(id INTEGER PRIMARY KEY,project TEXT,created INTEGER,info TEXT)')
  if(action==='assetAdd'){
    const info={label:String(opts.label||'').trim().slice(0,100)}
    if(opts.url?.trim())info.link=linkInfo(opts.url)
    if(opts.content){
      const bytes=Buffer.from(opts.content,'base64')
      const ext=opts.file?.split('.').pop()?.toLowerCase()
      if(!['png','jpg','jpeg','webp','json','html','svg'].includes(ext)||bytes.length>5000000)throw Error('请使用 5 MB 以内的设计导出文件')
      info.original=opts.file.slice(0,180)
      if(['json','html','svg'].includes(ext)){
        const text=bytes.toString()
        if(ext==='json')JSON.parse(text)
        info.issues=ext==='html'?audit(text):[]
        info.matches=(await library(path)).items.filter(t=>text.toLowerCase().includes(t.name.toLowerCase())).map(t=>t.path).slice(0,50)
      }
      const dest=join(directory,'design-assets')
      await mkdir(dest,{recursive:true,mode:0o700})
      info.file=join(dest,randomUUID()+'.'+ext)
      await writeFile(info.file,bytes,{flag:'wx',mode:0o600})
    }
    if(!info.file&&!info.link)throw Error('请填写链接或选择导出文件')
    db.prepare('INSERT INTO studio_assets(project,created,info) VALUES(?,?,?)').run(path,Date.now(),JSON.stringify(info))
  }
  if(action==='assetVariants')return {code:variants(opts.name,opts.states,opts.code)}
  return {assets:db.prepare('SELECT * FROM studio_assets WHERE project=? ORDER BY id DESC').all(path).map(r=>({id:r.id,created:r.created,...JSON.parse(r.info)}))}
}
