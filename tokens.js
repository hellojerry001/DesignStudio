import {readdir,readFile,realpath,lstat,writeFile,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import postcss from 'postcss'
import {parse} from '@babel/parser'
import {parse as parseColor,converter,formatHex8,clampRgb} from 'culori'

function color(value){
  // Culori accepts bare hex digits, including numeric weights such as 400.
  if(/^[0-9a-f]{3,8}$/i.test(value.trim()))return undefined
  try{return parseColor(value)}catch{return undefined}
}
const rgb=converter('rgb'),lab=converter('oklab')
const categories={colors:'颜色',fontFamily:'字体',fontSize:'字号',lineHeight:'行高',fontWeight:'字重',spacing:'间距',borderRadius:'圆角',boxShadow:'投影'}
function category(name,value){
  if(color(value)||/gradient\(|^--color-/.test(value)||name.startsWith('--color-'))return '颜色'
  for(const [pattern,label] of [[/line-height|leading/,'行高'],[/weight/,'字重'],[/font-size|title(?:-[\w]+)*-size|--text-(?:\d*x?[slm]|base)|size-text/,'字号'],[/font|family/,'字体'],[/radius|rounded/,'圆角'],[/shadow/,'投影'],[/space|spacing|gap|padding|margin/,'间距']])if(pattern.test(name))return label
  return '其他'
}

// Read literal theme declarations only. Never load project configuration as a module.
function tailwind(code,emit,warn){
  const ast=parse(code,{sourceType:'unambiguous',plugins:['typescript']})
  const obj=n=>n?.type==='ObjectExpression'?n.properties:[]
  const key=n=>n.key?.name??n.key?.value
  const scalar=n=>['StringLiteral','NumericLiteral'].includes(n?.type)?String(n.value):n?.type==='TemplateLiteral'&&!n.expressions.length?n.quasis[0].value.cooked:null
  function flatten(n,type,path){
    if(n?.type==='ObjectExpression'){
      for(const p of obj(n))if(key(p)!=null&&!p.computed)flatten(p.value,type,[...path,key(p)])
      else warn()
    }else if(n?.type==='ArrayExpression'){
      const [first,second]=n.elements
      if(type==='fontSize'){
        flatten(first,type,path)
        const line=obj(second).find(p=>key(p)==='lineHeight')?.value??second
        if(scalar(line)!=null)flatten(line,'lineHeight',path)
      }else if(n.elements.every(v=>scalar(v)!=null))emit([type,...path].join('.'),n.elements.map(scalar).join(', '),categories[type],n.loc.start.line)
      else warn()
    }else if(scalar(n)!=null)emit([type,...path].join('.'),scalar(n),categories[type],n.loc.start.line)
    else warn()
  }
  function theme(n){
    for(const p of obj(n)){
      if(key(p)==='extend')theme(p.value)
      else if(Object.hasOwn(categories,key(p)))flatten(p.value,key(p),[])
      else if(!p.key)warn()
    }
  }
  for(const statement of ast.program.body){
    let n=statement.declaration||statement.expression?.right
    if(n?.type==='Identifier')n=ast.program.body.flatMap(s=>s.declarations||[]).find(d=>d.id.name===n.name)?.init
    if(n?.type==='CallExpression')n=n.arguments[0]
    for(const p of obj(n?.expression||n))if(key(p)==='theme')theme(p.value)
  }
}
const skip=/^(node_modules|coverage|vendor|storybook-static|build|out|__tests__)$/
export async function scanTokens(root){
  if(await realpath(root)!==root)throw Error('项目目录已改变')
  const items=[],hard=[],warnings=new Set()
  let count=0,bytes=0
  async function walk(folder){
    const entries=await readdir(join(root,folder),{withFileTypes:true})
    for(const f of entries.sort((a,b)=>a.name.localeCompare(b.name))){
      if(++count>16000||bytes>24000000){warnings.add('达到扫描上限，结果不完整');return}
      if(f.name.startsWith('.')||skip.test(f.name))continue
      const path=join(folder,f.name)
      if(f.isDirectory()){await walk(path);continue}
      const tw=/^tailwind\.config\.[cm]?[jt]s$/.test(f.name)
      if(!f.isFile()||!tw&&(!/\.(css|scss|less|vue|svelte|html|jsx|tsx)$/.test(path)||path.endsWith('.min.css')))continue
      const file=join(root,path)
      const size=(await lstat(file)).size
      if(size>1500000){warnings.add(path+' 过大，已跳过');continue}
      bytes+=size
      const code=await readFile(file,'utf8')
      function add(name,value,kind,line,scope='',source='Tailwind'){
        if(items.length>=3000||value.length>1024){warnings.add('已略过超长或超量变量');return}
        items.push({name,value,kind,line,path,scope,source})
      }
      function literal(prop,value,line){
        if(!/(color|background|border|shadow|font|line-height|padding|margin|gap|fill|stroke|radius)/i.test(prop))return
        const raw=value.replace(/var\([^)]*\)|url\([^)]*\)/gi,'')
        if(!/(#[\da-f]{3,8}\b|(?:rgb|hsl|oklch)a?\(|\d(?:px|rem|em)\b)/i.test(raw)&&!color(raw)&&!(/font|line-height/i.test(prop)&&raw.trim()))return
        if(hard.length<1000)hard.push({prop,value:value.slice(0,180),path,line})
        else warnings.add('仅展示前 1000 处硬编码')
      }
      function css(text,offset=0){
        postcss.parse(text,{from:file}).walkDecls(d=>{
          const line=d.source.start.line+offset
          if(!d.prop.startsWith('--'))return literal(d.prop,d.value,line)
          let scope=[],theme=false
          for(let p=d.parent;p&&p.type!=='root';p=p.parent){
            if(p.name==='theme')theme=true
            scope.unshift(p.selector||'@'+p.name+' '+p.params)
          }
          add(d.prop,d.value,category(d.prop,d.value),line,scope.join(' ').slice(0,150),theme?'Tailwind':'CSS')
        })
      }
      try{
        if(tw)tailwind(code,add,()=>warnings.add(path+' 含动态配置，仅读取静态值'))
        else if(/\.(css|less|scss)$/.test(path))css(code)
        else{
          for(const m of code.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))css(m[1],code.slice(0,m.index).split('\n').length-1)
          code.split('\n').forEach((s,i)=>{
            for(const m of s.matchAll(/\b([\w-]+)\s*:\s*['"]([^'"]+)['"]/g))literal(m[1],m[2],i+1)
            for(const m of s.matchAll(/\bstyle=['"]([^'"]+)['"]/g))css('a{'+m[1].replaceAll('&quot;', '"').replaceAll('&#39;',"'")+'}',i)
          })
        }
      }catch{warnings.add(path+' 部分语法无法解析')}
    }
  }
  await walk('')
  const names=new Map(),ids=new Set(),occurrences=new Map()
  for(const t of items){
    const key=t.name.replace(/[^a-zA-Z0-9_\u0080-\uffff-]+/g,'-').replace(/^-+/,'')||'token'
    let id=key,i=1
    while(ids.has(id)||['__proto__','constructor','prototype'].includes(id))id=key+'-'+(++i)
    const identity=JSON.stringify([t.path,t.scope,t.name])
    const index=occurrences.get(identity)||0
    occurrences.set(identity,index+1)
    t.link=createHash('sha256').update(identity+':'+index).digest('hex')
    ids.add(id);t.id=id
    if(!names.has(t.name))names.set(t.name,[])
    names.get(t.name).push(t)
  }
  for(const t of items){
    const seen=new Set([t])
    let cur=t
    while(true){
      const alias=cur.value.match(/^var\(\s*(--[\w-]+)\s*(?:,.*)?\)$/s)
      if(!alias)break
      const choices=names.get(alias[1])||[]
      const next=choices.find(v=>v.scope===cur.scope&&v.path===cur.path)||choices.find(v=>v.scope===cur.scope)||choices.find(v=>/^:root|^@theme/.test(v.scope))||choices[0]
      if(!next||seen.has(next)){t.issue=next?'循环引用':'未找到 '+alias[1];break}
      if(!t.ref)t.ref=next.id
      seen.add(next);cur=next
    }
    t.resolved=cur.value
    if(t.kind==='其他')t.kind=cur.kind
    const c=color(t.resolved)
    if(c){t.hex=formatHex8(c);t.kind='颜色'}
  }
  const palette=items.filter(t=>t.hex&&!t.ref).map(t=>({...lab(t.hex),t}))
  const pairs=[]
  outer:for(const [i,x] of palette.entries())for(let j=0;j<i;j++){
    const y=palette[j]
    const distance=Math.hypot(x.l-y.l,x.a-y.a,x.b-y.b,x.alpha-y.alpha)
    if(distance<=0.035)pairs.push({a:x.t.id,b:y.t.id,same:x.t.hex===y.t.hex})
    if(pairs.length>=500){warnings.add('仅展示前 500 对颜色');break outer}
  }
  return {items,hard,pairs,warnings:[...warnings]}
}

export function tokenJSON(items,mapping={}){
  return Object.fromEntries(items.map(t=>{
    const v=t.resolved
    const dim=v.match(/^(-?(?:\d+\.?\d*|\.\d+))(px|rem)$/)
    let type='string',value=v
    if(t.hex){
      const c=rgb(clampRgb(color(v)))
      type='color'
      value={colorSpace:'srgb',components:[c.r,c.g,c.b],alpha:c.alpha??1}
    }else if(dim){type='dimension';value={value:Number(dim[1]),unit:dim[2]}}
    else if(/^-?\d+(\.\d+)?$/.test(v)){type='number';value=Number(v)}
    else if(t.kind==='字体'){type='fontFamily';value=v.split(',').map(s=>s.trim().replace(/^["']|["']$/g,''))}
    if(t.ref&&!t.issue)value='{'+t.ref+'}'
    return [t.id,{$type:type,$value:value,$extensions:{'design.studio':{name:t.name,scope:t.scope,path:t.path,raw:t.value,masterGo:mapping[t.link]||undefined}}}]
  }))
}

const signature='// Generated by Design Studio: Foundations\n'
export async function syncStory(root,items,{preview=false}={}){
  const read=async file=>{
    if(await realpath(file)!==file)throw Error('不支持软链接配置')
    return readFile(file,'utf8')
  }
  const pkg=JSON.parse(await read(join(root,'package.json')))
  const deps={...pkg.dependencies,...pkg.devDependencies}
  let main
  for(const ext of ['js','ts','mjs','cjs','mts','cts']){
    try{main=await read(join(root,'.storybook','main.'+ext));break}catch(e){if(e.code!=='ENOENT')throw e}
  }
  if(!main)throw Error('请先安装并配置 Storybook')
  const glob=main.match(/['"]\.\.\/([\w/-]*)(?:\*\*\/)?\*\.stories\.[^'"]*js[^'"]*['"]/)
  if(!glob)throw Error('无法确定 Stories 目录，请配置静态 *.stories.js 匹配规则')
  const folder=glob[1].replace(/\/$/,'')
  let dir=root
  for(const part of folder.split('/').filter(Boolean)){
    dir=join(dir,part)
    if(preview){
      const info=await lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e})
      if(info&&!info.isDirectory())throw Error('不支持软链接或非目录路径')
    }else{
      try{await mkdir(dir)}catch(e){if(e.code!=='EEXIST')throw e}
      if(await realpath(dir)!==dir)throw Error('不支持软链接目录')
    }
  }
  const file=join(dir,'DesignStudioTokens.stories.js')
  let flag='wx',old
  try{
    old=await read(file)
    if(!old.startsWith(signature))throw Error('已有同名手写文件，未覆盖')
    flag='w'
  }catch(e){if(e.code!=='ENOENT')throw e}
  const react=Object.keys(deps).some(k=>/^@storybook\/(react|nextjs)/.test(k))
  const vue3=!!deps['@storybook/vue3-vite']||!!deps['@storybook/vue3-webpack5']
  const vue2=!!deps['@storybook/vue-webpack5']||!!deps['@storybook/vue']
  if(!react&&!vue3&&!vue2&&!main.includes('html')&&!deps['@storybook/html-vite'])throw Error('当前支持 HTML、Vue 与 React Storybook')
  const data=items.map(t=>[t.kind,t.name,t.value,t.hex||'',t.scope])
  const source=signature+(react?"import {createElement as h} from 'react'\n":vue3?"import {h} from 'vue'\n":vue2?'':"function h(tag,attrs,...children){const el=document.createElement(tag);Object.assign(el.style,attrs.style);el.append(...children);return el}\n")+
    'const rows='+JSON.stringify(data)+'\n'+
    "function render("+(vue2?'h':'')+"){return h('div',{style:{padding:'24px',fontFamily:'system-ui'}},...rows.map(([kind,name,value,hex,scope],key)=>h('div',{key,style:{padding:'12px',borderBottom:'1px solid #ddd',overflowWrap:'anywhere'}},h('span',{style:{display:'inline-block',verticalAlign:'middle',width:'42px',height:'26px',marginRight:'12px',borderRadius:'5px',backgroundColor:hex}},hex?'':'Aa'),kind+' · '+name+'  '+value+'  '+scope)))}\n"+
    "export default {title:'Foundations/Design Studio Tokens'}\nexport const Overview={render:"+(vue2?'()=>({render})':vue3?'()=>({setup:()=>()=>render()})':'()=>render()')+"}\n"
  if(preview)return {file,overwrite:flag==='w',digest:createHash('sha256').update(JSON.stringify([old,source])).digest('hex')}
  await writeFile(file,source,{flag})
  return {file}
}
