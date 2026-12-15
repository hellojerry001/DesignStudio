import {createServer,createConnection} from 'node:net'
import {join} from 'node:path'
import {lstatSync,mkdirSync,unlinkSync} from 'node:fs'

export const socketPath=directory=>join(directory,'mcp','agent.sock')

// A private local stream per MCP session. Keep service ownership in DSH so
// closing an agent does not stop the user's running site or Storybook.
export function listenMcp(directory,execute,board){
  const file=socketPath(directory)
  const peers=new Set()
  let closed=false,retried=false,probe
  const listener=createServer(async socket=>{
    peers.add(socket)
    let api
    socket.on('error',()=>socket.destroy())
    socket.once('close',()=>{peers.delete(socket);api?.close().catch(()=>{})})
    try{
      const [{studioMcp},{StdioServerTransport}]=await Promise.all([
        import('./mcp-tools.js'),import('@modelcontextprotocol/sdk/server/stdio.js')
      ])
      if(closed||socket.destroyed)return
      api=studioMcp(execute,{live:true,board})
      await api.connect(new StdioServerTransport(socket,socket,{maxBufferSize:256*1024}))
    }catch(e){console.error('Design Studio MCP:',e.message);socket.destroy()}
  })
  listener.maxConnections=16
  const fail=e=>console.error('Design Studio MCP unavailable:',e.message)
  listener.on('error',e=>{
    if(e.code!=='EADDRINUSE'||retried||closed)return fail(e)
    retried=true
    probe=createConnection(file)
    probe.once('connect',()=>{probe.end();fail(e)})
    probe.once('error',err=>{
      if(closed||err.code!=='ECONNREFUSED')return fail(err)
      try{
        const s=lstatSync(file)
        if(!s.isSocket()||s.uid!==process.getuid())return fail(e)
        unlinkSync(file)
        listener.listen(file)
      }catch(error){fail(error)}
    })
  })
  try{
    const folder=join(directory,'mcp')
    mkdirSync(folder,{recursive:true,mode:0o700})
    const s=lstatSync(folder)
    if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077))throw Error('需要私有 MCP 目录，权限为 0700。')
    if(Buffer.byteLength(file)>103)throw Error('DSH_HOME 路径过长。')
    listener.listen(file)
    listener.unref()
  }catch(e){fail(e)}
  return ()=>{
    closed=true
    probe?.destroy()
    for(const socket of peers)socket.destroy()
    listener.close()
  }
}
