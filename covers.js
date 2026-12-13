import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const execute=promisify(execFile)
let queue=Promise.resolve()

async function snapshot(url) {
  if(!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(url)) throw Error('仅支持本机预览')
  const directory=await mkdtemp(join(tmpdir(),'studio-cover-'))
  try{
    const file=join(directory,'cover.png')
    await execute('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',[
      '--headless','--no-first-run','--disable-background-networking','--disable-sync',
      '--user-data-dir='+directory,'--window-size=960,540','--hide-scrollbars',
      '--virtual-time-budget=2000','--screenshot='+file,url
    ],{timeout:18000,maxBuffer:1024*1024})
    return await readFile(file)
  }finally{
    await rm(directory,{recursive:true,force:true,maxRetries:3})
  }
}

export function covers(ctx,database){
  let closed=false
  const setup=()=>{
    const db=database()
    db.exec('CREATE TABLE IF NOT EXISTS covers(path TEXT PRIMARY KEY, id TEXT UNIQUE, image BLOB)')
    return db
  }
  const dispose=ctx.webServer.register({kind:'exact',path:'/design-studio/cover',auth:'required',
    handler(req,res){
      const id=new URL(req.url,'http://localhost').searchParams.get('id')
      const row=setup().prepare('SELECT image FROM covers WHERE id=?').get(id)
      if(!row){res.statusCode=404;return res.end()}
      res.setHeader('Content-Type','image/png')
      res.setHeader('Cache-Control','private, max-age=86400')
      res.end(row.image)
    }
  })
  return {
    close(){closed=true;dispose()},
    ids(){return new Map(setup().prepare('SELECT path,id FROM covers').all().map(row=>[row.path,row.id]))},
    remove(path){setup().prepare('DELETE FROM covers WHERE path=?').run(path)},
    capture(path,job){
      if(job.capturing)return
      job.capturing=true
      job.coverError=false
      queue=queue.then(async()=>{
        if(closed||!job.child)return
        await new Promise(done=>setTimeout(done,900))
        if(closed||!job.child)return
        const image=await snapshot(job.url)
        if(!closed&&job.child)setup().prepare('INSERT OR REPLACE INTO covers VALUES (?,?,?)').run(path,randomUUID(),image)
      }).catch(()=>{job.coverError=true}).finally(()=>{job.capturing=false})
    }
  }
}
