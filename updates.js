import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse } from '@babel/parser'
import { environment } from './runtime.js'

const exec = promisify(execFile)
const repository = 'hellojerry001/DesignStudio'
const sources = ['https://github.com/' + repository + '.git', 'git@github.com:' + repository + '.git']
const manifest = '.design-studio-install.json'
const required = ['package.json', 'package-lock.json', 'index.js', 'client.js', 'updates.js', 'cordis.patch.yml']
const stat = path => lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
const digest = data => createHash('sha256').update(data).digest('hex')
const managed = name => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.js$/.test(name) || required.includes(name)
const readJSON = async path => JSON.parse(await readFile(path, 'utf8'))
const safeEnv = () => ({
  ...environment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8',
})

class UpdateError extends Error {}
function requireValid(ok, message) {
  if (!ok) throw new UpdateError(message)
}

// Never check out remote hooks, filters, symlinks, or arbitrary paths into the plugin.
async function fetchSnapshot() {
  const tmp = await mkdtemp(join(tmpdir(), 'design-studio-check-'))
  const run = async (...args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd:tmp, env:safeEnv(), timeout:30000, maxBuffer:2*1024*1024, encoding:'buffer',
  })).stdout
  try {
    let repo
    for (const [i, source] of sources.entries()) {
      try {
        await run('clone','--quiet','--no-checkout','--depth=1','--single-branch','--no-tags','--branch','main',source,String(i))
        repo=String(i)
        break
      } catch (e) {
        if (e.code === 'ENOENT') throw new UpdateError('未检测到 Git，请安装 Git 后再检查更新。')
      }
    }
    requireValid(repo, '无法读取 GitHub 的 main 分支，请检查网络和仓库读取权限。')
    const git = (...args) => run('-C',repo,...args)
    const sha = (await git('rev-parse','HEAD')).toString().trim()
    const entries = (await git('ls-tree','-z','HEAD')).toString().split('\0').filter(Boolean)
    const files = new Map()
    let size = 0
    for (const entry of entries) {
      const meta=entry.slice(0,entry.indexOf('\t'))
      const name=entry.slice(entry.indexOf('\t')+1)
      if (!managed(name)) continue
      requireValid(!files.has(name), '远端文件名重复。')
      requireValid(/^100(644|755) blob [0-9a-f]{40}$/.test(meta) && files.size < 150, '远端文件类型或数量异常。')
      const content = await git('cat-file','blob',meta.split(' ')[2])
      size += content.length
      requireValid(size <= 8*1024*1024, '插件源码超过 8 MB，请检查仓库内容。')
      files.set(name,content)
    }
    return {sha, files}
  } finally {
    await rm(tmp,{recursive:true,force:true})
  }
}

function validate({sha,files}) {
  requireValid(/^[a-f0-9]{40}$/.test(sha), '远端提交无效。')
  requireValid(files.has('package.json'), 'main 分支还没有插件版本，请等待首次推送。')
  requireValid(required.every(k=>files.has(k)), '远端插件缺少入口、更新模块或依赖锁文件。')
  try {
    const pkg = JSON.parse(files.get('package.json'))
    const lock = JSON.parse(files.get('package-lock.json'))
    requireValid(pkg.name==='dsh-plugin-design-studio' && pkg.type==='module' && pkg.main==='./index.js'
      && pkg.exports?.['./client']==='./client.js' && pkg.dsh?.bundle?.patch==='./cordis.patch.yml'
      && /^\d+\.\d+\.\d+$/.test(pkg.version) && lock.name===pkg.name && lock.version===pkg.version
      && lock.packages[''].version===pkg.version, '插件标识、版本或依赖锁文件不匹配。')
    for(const dep of ['dependencies','optionalDependencies','devDependencies']) {
      requireValid(JSON.stringify(pkg[dep]||{})===JSON.stringify(lock.packages[''][dep]||{}),'依赖声明与锁文件不一致。')
    }
    for (const [name,content] of files) {
      requireValid(managed(name), '存在不支持的插件路径。')
      if (!name.endsWith('.js')) continue
      const ast=parse(content.toString(),{sourceType:'module'})
      for (const node of ast.program.body) {
        const spec=node.source?.value
        if (spec?.startsWith('.')) requireValid(spec.startsWith('./') && files.has(spec.slice(2)), '缺少插件模块 '+spec)
      }
    }
    return pkg.version
  } catch(e) {
    if (e instanceof UpdateError) throw e
    throw new UpdateError('远端插件配置或源码无法解析，已取消更新。')
  }
}

async function fingerprint(root,name) {
  const path=join(root,name)
  const info=await stat(path)
  if (!info) return null
  requireValid(info.isFile(), '插件文件不是普通文件，已停止更新。')
  return digest(await readFile(path))
}

// A release-only version bump should not force an npm download.
function dependencyKey(lock) {
  delete lock.version
  delete lock.packages[''].version
  return JSON.stringify(lock)
}

async function installDependencies(stage) {
  try {
    await exec('npm',['ci','--ignore-scripts','--no-audit','--no-fund'],{
      cwd:stage,env:environment(),timeout:120000,maxBuffer:1024*1024,
    })
  } catch {
    throw new UpdateError('依赖安装失败，请检查 npm 和网络。当前插件未被替换。')
  }
}

// Stage on the same volume. Only replace known files and keep the previous copies.
async function applyFiles(root,plan,install,move) {
  const work=await mkdtemp(join(dirname(root),'.design-studio-update-'))
  const stage=join(work,'next'), backup=join(work,'previous')
  const undo=[]
  let retain=false
  try {
    await mkdir(stage)
    await mkdir(backup)
    for (const [name,body] of plan.files) await writeFile(join(stage,name),body)
    const hashes=Object.fromEntries([...plan.files].map(([key,data])=>[key,digest(data)]))
    await writeFile(join(stage,manifest),JSON.stringify({sha:plan.sha,hashes},null,2)+'\n')
    if(plan.dependencies) await install(stage)
    for(const [name,hash] of plan.before) {
      requireValid(await fingerprint(root,name)===hash,'本地文件在检查后有变化，请重新检查。')
    }
    requireValid(!await stat(join(root,'.git')),'源码目录请使用 Git 更新。')
    const names=[...plan.changes,manifest]
    if(plan.dependencies) names.push('node_modules')
    for(const name of names) {
      const target=join(root,name), old=join(backup,name), next=join(stage,name)
      const existing=await stat(target)
      requireValid(!existing?.isSymbolicLink(),'安装目录包含软链接，已停止替换。')
      if(existing) {
        await move(target,old)
        undo.push(()=>rename(old,target))
      }
      if(await stat(next)) {
        await move(next,target)
        undo.push(()=>rename(target,next))
      }
    }
    retain=true
    return backup
  } catch(e) {
    for (const restore of undo.reverse()) {
      try { await restore() } catch { retain=true }
    }
    if(retain) throw new UpdateError('回滚未完成，请保留目录并检查备份 '+backup)
    throw e
  } finally {
    await rm(retain?stage:work,{recursive:true,force:true}).catch(()=>{})
  }
}

export function createUpdater(root,{fetch=fetchSnapshot,install=installDependencies,move=rename}={}) {
  let pending, restart, busy=false
  async function status() {
    const current=(await readJSON(join(root,'package.json'))).version
    const record=await stat(join(root,manifest)) ? await readJSON(join(root,manifest)) : null
    return {current, repository, revision:record?.sha, ...restart}
  }
  async function run(action,ticket) {
    requireValid(!busy,'正在处理更新，请稍候。')
    busy=true
    try {
      if(restart) return await status()
      if(action==='install') {
        requireValid(pending && ticket===pending.ticket && Date.now()<pending.expires,'更新确认已过期，请重新检查。')
        const plan=pending
        pending=null
        const backup=await applyFiles(root,plan,install,move)
        restart={restart:true,backup}
        return await status()
      }
      requireValid(action==='check','未知操作。')
      pending=null
      const local=await status()
      const snapshot=await fetch()
      const latest=validate(snapshot)
      const {files,sha}=snapshot
      const info={...local,latest,sha}
      if(latest.localeCompare(local.current,'en',{numeric:true})<0) return {...info,ahead:true}
      const before=new Map([[manifest,await fingerprint(root,manifest)]])
      const saved=before.get(manifest)?(await readJSON(join(root,manifest))).hashes:{}
      const changes=[], conflicts=[]
      const developer=!!await stat(join(root,'.git'))
      for(const key of new Set([...files.keys(),...Object.keys(saved)])) {
        requireValid(managed(key),'本地安装记录异常。')
        const hash=await fingerprint(root,key)
        before.set(key,hash)
        if(hash===(files.has(key)?digest(files.get(key)):null)) continue
        if(hash && Object.keys(saved).length && saved[key]!==hash) conflicts.push(key)
        changes.push(key)
      }
      if(!changes.length) return {...info,latestInstalled:true}
      if(developer) return {...info,developer:true,changes}
      requireValid(!conflicts.length,'检测到本地修改，请先备份并处理冲突文件 '+conflicts.join('、'))
      const dependencies=!await stat(join(root,'node_modules')) || !before.get('package-lock.json') ||
        dependencyKey(await readJSON(join(root,'package-lock.json')))!==dependencyKey(JSON.parse(files.get('package-lock.json')))
      pending={...snapshot,before,changes,dependencies,ticket:randomUUID(),expires:Date.now()+600000}
      return {...info,changes,dependencies,ticket:pending.ticket}
    } finally { busy=false }
  }
  return {status,run}
}

export function registerUpdates(ctx) {
  const root=dirname(fileURLToPath(import.meta.url))
  const updater=realpath(root).then(path=>createUpdater(path))
  return ctx.webServer.register({
    kind:'exact',path:'/design-studio/updates',auth:'required',
    async handler(req,res) {
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Content-Type','application/json; charset=utf-8')
      const reply=(code,value)=>{res.statusCode=code;res.end(JSON.stringify(value))}
      try {
        if(req.method==='GET') return reply(200,await (await updater).status())
        if(req.method!=='POST') return reply(405,{error:'请求方式不支持。'})
        if(req.headers['content-type']?.split(';')[0]!=='application/json' || req.headers['x-design-studio']!=='updates') return reply(415,{error:'请求格式错误。'})
        let body=''
        for await(const chunk of req) {
          body+=chunk
          if(body.length>1024) return reply(413,{error:'请求过长。'})
        }
        const {action,ticket}=JSON.parse(body)
        reply(200,await (await updater).run(action,ticket))
      } catch(e) {
        reply(400,{error:e instanceof UpdateError?e.message:'无法完成更新，请检查网络、插件目录权限和磁盘空间。'})
      }
    },
  })
}
