import {join} from 'node:path'
import {homedir} from 'node:os'
import {createConnection} from 'node:net'
import {setTimeout as delay} from 'node:timers/promises'
import {socketPath} from './mcp-bridge.js'

const dir=join(process.env.DSH_HOME||join(homedir(),'.dsh'),'storages','design-studio')
async function desktop(){
  for(let i=0;i<25;i++){
    const socket=createConnection(socketPath(dir))
    try{
      await new Promise((ok,fail)=>{socket.once('error',fail);socket.once('connect',ok)})
    }catch(e){
      if(!['ECONNREFUSED','ENOENT'].includes(e.code))throw e
      await delay(200)
      continue
    }
    socket.on('error',()=>socket.destroy())
    socket.on('close',()=>process.stdin.pause())
    process.stdin.pipe(socket).pipe(process.stdout)
    return
  }
  throw Error('请先打开 DSH 并加载 Design Studio，再重新连接 MCP。')
}

// Features create their own tables on first use in DSH. An older or new
// workspace may not have them yet. Keep absent tables in memory only.
function readonlyStore(db){
  db.exec('PRAGMA temp_store=MEMORY')
  const exists=db.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?")
  const temporary=new Set()
  return {
    prepare:sql=>db.prepare(sql),
    exec(sql){
      for(const statement of sql.split(';').map(x=>x.trim()).filter(Boolean)){
        const name=/^CREATE TABLE IF NOT EXISTS (\w+)\s*\(/i.exec(statement)?.[1]
        if(!name)throw Error('只读连接不允许修改数据库。')
        if(exists.get(name)){
          if(temporary.delete(name))db.exec('DROP TABLE temp.'+name)
        }else if(!temporary.has(name)){
          db.exec(statement.replace(/^CREATE TABLE/i,'CREATE TEMP TABLE'))
          temporary.add(name)
        }
      }
    }
  }
}

async function readonly(){
  const [{DatabaseSync},{StdioServerTransport},{studioMcp},{projectService}]=await Promise.all([
    import('node:sqlite'),import('@modelcontextprotocol/sdk/server/stdio.js'),import('./mcp-tools.js'),import('./projects.js')
  ])
  let db,store
  const service=projectService(()=>{
    if(!store){
      try{db=new DatabaseSync(join(dir,'studio.db'),{readOnly:true})}
      catch{throw Error('未找到可读的设计工作室数据库，请先在 DSH 中登记项目。')}
      store=readonlyStore(db)
    }
    return store
  },dir)
  const api=studioMcp(service.execute,{access:service.access})
  process.stdin.once('end',()=>{service.close();db?.close()})
  await api.connect(new StdioServerTransport(process.stdin,process.stdout,{maxBufferSize:256*1024}))
}

try{
  const args=process.argv.slice(2)
  if(args.length===1&&args[0]==='--desktop')await desktop()
  else if(!args.length||args.length===1&&args[0]==='--read-only')await readonly()
  else throw Error('用法：node mcp.js [--desktop | --read-only]')
}catch(e){console.error(e.message);process.exitCode=1}
