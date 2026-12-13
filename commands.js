import { homedir } from 'node:os'
import { access,readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { environment } from './runtime.js'

const exists=path=>access(path).then(()=>true,()=>false)

export async function managerFor(path,pkg){
  const declared=/^(npm|pnpm|yarn|bun)(?:@|$)/.exec(pkg.packageManager)?.[1]
  if(declared)return declared
  for(const [lock,name] of [['pnpm-lock.yaml','pnpm'],['yarn.lock','yarn'],['bun.lock','bun'],['bun.lockb','bun'],['package-lock.json','npm']]){
    if(await exists(join(path,lock)))return name
  }
  return 'npm'
}

export async function dependencies(path){
  const pkg=JSON.parse(await readFile(join(path,'package.json'),'utf8'))
  const manager=await managerFor(path,pkg)
  const names=Object.keys({...pkg.dependencies,...pkg.devDependencies})
  const pnp=manager==='yarn'&&await exists(join(path,'.pnp.cjs'))
  const missing=[]
  if(!pnp){
    for(let i=0;i<names.length;i+=32){
      await Promise.all(names.slice(i,i+32).map(async name=>{
        if(!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)||name==='..')return
        if(!await exists(join(path,'node_modules',name,'package.json')))missing.push(name)
      }))
    }
  }
  const version=tool=>promisify(execFile)(tool,['--version'],{cwd:homedir(),env:environment(),timeout:4000})
    .then(r=>r.stdout.trim().slice(0,60),()=>null)
  const [node,installed]=await Promise.all([version('node'),version(manager)])
  return {manager,node,installed,expected:pkg.engines?.node,total:names.length,missing:missing.sort(),pnp}
}

export function parseCommand(line){
  if(typeof line!=='string'||line.length>512||/[;&|<>$\x60\n\r\0]/.test(line))throw Error('请填写一条命令，不支持管道、重定向或 Shell 表达式。')
  const args=[]
  for(const part of line.trim().matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)|(["'])/g)){
    if(part[4])throw Error('请检查命令中的引号。')
    args.push(part[1]??part[2]??part[3])
  }
  if(!['npm','pnpm','yarn','bun','node','python3','vite','storybook'].includes(args[0])||args.length<2)
    throw Error('支持 npm、pnpm、yarn、bun、node、python3、vite 和 storybook 命令。')
  return args
}

export function commandFor(manager,command,custom,port){
  if(command==='@custom'){
    const [bin,...args]=parseCommand(custom)
    return [bin,...args.map(arg=>arg.replaceAll('{port}',String(port)))]
  }
  if(command==='@install')return [manager,'install',...(manager==='npm'?['--no-audit','--no-fund']:[])]
  return [manager,'run',command,...(port?[...(manager==='npm'?['--']:[]),'--port',String(port)]:[])]
}

export function diagnosis(log){
  if(/EADDRINUSE|address already in use|port .*in use/i.test(log))return '端口已占用，请更改首选端口或停止冲突服务。'
  if(/EBADENGINE|unsupported engine|requires Node|incompatible.*node/i.test(log))return 'Node.js 版本不符合要求，请检查项目声明的版本。'
  if(/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET/.test(log))return '网络连接失败，请检查网络和依赖源。'
  if(/EACCES|EPERM/.test(log))return '文件或目录访问被拒绝，请检查目录权限。'
  if(/spawn .*ENOENT/.test(log))return '未找到运行工具，请检查包管理器和环境路径。'
  if(/MODULE_NOT_FOUND|cannot find (module|package)|not found/i.test(log))return '未找到模块、文件或命令，请检查路径及项目依赖。'
  return '无法确定原因，请查看日志中的首条错误。'
}
