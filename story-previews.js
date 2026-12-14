// Render only stories listed by the running project. No arbitrary URL or script
// comes from the client. Use fresh contexts and share at most two Chrome pages.
async function render(browser,origin,id,compact){
  const viewport=compact?{width:530,height:321}:{width:760,height:460}
  const page=await browser.newPage({viewport,serviceWorkers:'block',locale:'zh-CN'})
  try{
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
    await page.goto(origin+'/iframe.html?viewMode=story&id='+encodeURIComponent(id),{waitUntil:'domcontentloaded',timeout:12000})
    await page.waitForSelector('body.sb-show-main :is(#storybook-root,#root) > *, body.sb-show-main [role=dialog]',{timeout:9000,state:'attached'})
    await page.waitForTimeout(420)
    if(await page.locator('vite-error-overlay').count()||!await page.locator('body.sb-show-main').count())throw Error('示例渲染失败')
    return await page.screenshot({type:'jpeg',quality:82,animations:'disabled',timeout:4000})
  }finally{await page.close().catch(()=>{})}
}

export function storyPreviews(database){
  const table=()=>{
    const db=database()
    db.exec('CREATE TABLE IF NOT EXISTS story_previews(project TEXT, story TEXT, image BLOB, source TEXT, PRIMARY KEY(project,story))')
    return db
  }
  let browser,closed=false,timer,active=0
  const queue=[],pending=new Map()
  async function launch(){
    const {chromium}=await import('playwright-core')
    return chromium.launch({channel:'chrome',chromiumSandbox:true,headless:true,timeout:10000})
  }
  function shutdown(){
    clearTimeout(timer)
    browser?.then(b=>b.close()).catch(()=>{})
    browser=null
  }
  function next(){
    clearTimeout(timer)
    if(!active&&!queue.length){
      timer=setTimeout(shutdown,15000)
      timer.unref()
    }
    while(active<2&&queue.length){
      const {capture,resolve,reject}=queue.shift()
      active++
      capture().then(resolve,reject).finally(()=>{active--;next()})
    }
  }
  return {
    close(){closed=true;shutdown()},
    remove(path){table().prepare('DELETE FROM story_previews WHERE project=?').run(path)},
    register(path,result,job,refresh){
      const identity=e=>JSON.stringify([e.path,e.name])
      const cached=table().prepare('SELECT story,source FROM story_previews WHERE project=?').all(path)
      result.cached=cached.map(r=>r.story)
      if(result.origin==='source'){
        const keys=new Map(cached.map(r=>[r.source,r.story]))
        for(const group of result.catalog)for(const e of group.examples)e.id=keys.get(identity(e))
      }
      if(job&&result.origin==='live'){
        job.storyIds=new Map(result.catalog.flatMap(g=>g.examples.map(e=>[e.id,{
          source:identity(e),compact:/buttons?|icons?|按钮|图标/i.test(g.title)
        }])))
        if(refresh||!job.rendered)job.rendered=new Set()
      }
    },
    async get(path,id,job){
      if(typeof id!=='string'||!id||id.length>600)throw Error('示例无效')
      const db=table()
      const old=db.prepare('SELECT image FROM story_previews WHERE project=? AND story=?').get(path,id)
      const response=image=>({image:'data:image/jpeg;base64,'+Buffer.from(image).toString('base64')})
      if(!job?.child||!job.storyIds?.has(id)||job.rendered.has(id)&&old)return old?response(old.image):{}
      const url=job.url
      if(!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(url))throw Error('无效的预览服务')
      const key=JSON.stringify([path,url,id])
      if(pending.has(key))return pending.get(key)
      const valid=()=>!closed&&job.child&&job.url===url&&job.storyIds.has(id)
      async function capture(){
        if(!valid())return {}
        const chrome=await (browser??=launch())
        if(!valid())return {}
        const {source,compact}=job.storyIds.get(id)
        const image=await render(chrome,url,id,compact)
        if(!valid())return {}
        db.prepare('INSERT OR REPLACE INTO story_previews VALUES (?,?,?,?)').run(path,id,image,source)
        db.prepare('DELETE FROM story_previews WHERE rowid IN (SELECT rowid FROM story_previews WHERE project=? ORDER BY rowid DESC LIMIT -1 OFFSET 160)').run(path)
        job.rendered.add(id)
        return response(image)
      }
      if(pending.size>=32)return {}
      const task=new Promise((resolve,reject)=>queue.push({capture,resolve,reject}))
        .catch(()=>old?{...response(old.image),stale:true}:{})
        .finally(()=>pending.delete(key))
      pending.set(key,task)
      next()
      return task
    }
  }
}
