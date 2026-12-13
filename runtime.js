import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { homedir } from 'node:os'

export function environment() {
  const paths=[process.env.PATH,'/opt/homebrew/bin','/usr/local/bin',join(homedir(),'.petclaw/node/bin'),join(homedir(),'Library/pnpm'),join(homedir(),'.bun/bin'),'/usr/bin','/bin']
  return {...process.env,PATH:paths.filter(Boolean).join(':'),STORYBOOK_DISABLE_TELEMETRY:'1',CI:'1'}
}

export async function versions(){
  const tools=['node','npm','python3']
  return Object.fromEntries(await Promise.all(tools.map(async tool=>{
    try{
      const {stdout}=await promisify(execFile)(tool,['--version'],{cwd:homedir(),env:environment(),timeout:3500})
      return [tool,stdout.trim().slice(0,60)||'未检测到']
    }catch{return [tool,'未检测到']}
  })))
}

export function defaultPort(script){
  if(typeof script!=='string'||/[;&|<>$\x60\n]/.test(script))return
  const story=/^storybook\s+dev(?:\s|$)/.test(script)
  if(!story&&!/^vite(?:\s+preview)?(?:\s+-|$)/.test(script))return
  const explicit=script.match(/(?:^|\s)(?:--port|-p)(?:=|\s+)(\S+)/)
  if(explicit){
    const port=Number(explicit[1])
    return /^\d+$/.test(explicit[1])&&port>0&&port<=65535?port:undefined
  }
  return story?6006:/^vite\s+preview/.test(script)?4173:5173
}

function available(port,host){
  return new Promise((resolve,reject)=>{
    const server=createServer()
    server.once('error',err=>{
      if(['EADDRINUSE','EACCES'].includes(err.code))resolve(false)
      else if(host==='::1'&&['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(err.code))resolve(true)
      else reject(err)
    })
    server.listen({host,port,exclusive:true},()=>server.close(()=>resolve(true)))
  })
}

export async function freePort(preferred,reserved){
  for(let i=0;i<64;i++){
    const port=preferred+i<=65535?preferred+i:1024+i
    if(reserved(port))continue
    if(await available(port,'127.0.0.1')&&await available(port,'::1')&&!reserved(port))return port
  }
  throw Error('附近端口均被占用，请更换首选端口。')
}
