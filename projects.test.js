import { managerFor, parseCommand, commandFor, diagnosis } from './commands.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStarter } from './starter.js'
import { inspect, scan } from './projects.js'
import { defaultPort, freePort } from './runtime.js'
import { createServer } from 'node:net'

test('manager declaration takes precedence over lockfiles',async t=>{
  for(const [lock,name] of [['package-lock.json','npm'],['pnpm-lock.yaml','pnpm'],['yarn.lock','yarn'],['bun.lock','bun'],['bun.lockb','bun']]){
    const path=await fixture(t)
    await writeFile(join(path,lock),'')
    assert.equal(await managerFor(path,{}),name)
    assert.equal(await managerFor(path,{packageManager:'yarn@4.0.0'}),'yarn')
    assert.equal(commandFor(name,'@install')[0],name)
    assert.equal(commandFor(name,'dev')[0],name)
  }
})

test('custom commands preserve spaces, substitute ports and reject shell syntax',()=>{
  assert.deepEqual(commandFor('npm','@custom','node "a b.js" --port={port}',4123),['node','a b.js','--port=4123'])
  assert.throws(()=>parseCommand('node test.js && echo bad'))
  assert.throws(()=>parseCommand('node "broken'))
  assert.match(diagnosis('MODULE_NOT_FOUND'),/模块/)
  assert.match(diagnosis('EADDRINUSE'),/端口/)
})

test('recognize only supported development servers',()=>{
  assert.equal(defaultPort('vite --host 127.0.0.1'),5173)
  assert.equal(defaultPort('vite preview'),4173)
  assert.equal(defaultPort('storybook dev --port 6006 --exact-port'),6006)
  assert.equal(defaultPort('vite --port=4311'),4311)
  for(const command of ['vite build','vite --port 99999','storybook build','node server.js','vite && echo done','vite --port $PORT']){
    assert.equal(defaultPort(command),undefined)
  }
})

test('skip occupied and reserved ports without terminating other processes',async t=>{
  const server=createServer()
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const port=server.address().port
  const next=await freePort(port,n=>n===port+1)
  assert.notEqual(next,port)
  assert.notEqual(next,port+1)
  assert.ok(server.listening)
})

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'studio-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return root
}

test('workspace starter writes project guidance and respects opt-outs',async t=>{
  const root=await fixture(t)
  const guided=await createStarter(root,'guided','mobile',{storybook:false})
  assert.equal((await inspect(guided)).story,false)
  assert.match(await readFile(join(guided,'AGENTS.md'),'utf8'),/移动端/)
  assert.doesNotMatch(await readFile(join(guided,'.agents/skills/design-development/SKILL.md'),'utf8'),/storybook/i)
  const plain=await createStarter(root,'plain','pc',{guidance:false})
  await assert.rejects(readFile(join(plain,'AGENTS.md')),{code:'ENOENT'})
  assert.ok((await inspect(plain)).story)
})

test('static site takes precedence over build, Storybook stays independent',async t=>{
  const root=await fixture(t)
  await mkdir(join(root,'dist'))
  await writeFile(join(root,'dist/index.html'),'demo')
  await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'vite build',storybook:'storybook dev'}}))
  const item=await inspect(root)
  assert.deepEqual(item.commands,['@dist','build'])
  assert.ok(item.story)
})

test('both starters include shared tokens, stories and launch scripts',async t=>{
  const root=await fixture(t)
  for(const type of ['pc','mobile']){
    const path=await createStarter(root,type,type)
    const item=await inspect(path)
    assert.equal(item.commands[0],'dev')
    assert.ok(item.story)
    assert.match(await readFile(join(path,'Button.stories.js'),'utf8'),/button.js/)
    assert.match(await readFile(join(path,'Tokens.stories.js'),'utf8'),/tokens.css/)
    await assert.rejects(createStarter(root,type,type),{code:'EEXIST'})
  }
  await assert.rejects(createStarter(root,'../escape','pc'))
})

test('scan skips symlinks, hidden, dependencies and build outputs',async t=>{
  const root=await fixture(t)
  const demo=await createStarter(root,'demo','pc')
  await symlink(demo,join(root,'alias'))
  for(const dir of ['node_modules','.git','dist','storybook-static']){
    await mkdir(join(root,dir))
    await createStarter(join(root,dir),'ignored','mobile')
  }
  assert.deepEqual((await scan(root)).items.map(i=>i.name),['demo'])
})
