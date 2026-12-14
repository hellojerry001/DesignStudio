import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,readFile,realpath,rm,symlink,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setup,library} from './library.js'
import {inspect} from './projects.js'

async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'library-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return root
}
for(const [dep,framework] of [['@zto/zmi-presets-pc','vue-webpack5'],['@zto/zmi-presets-h5','vue3-vite'],['react','react-vite'],['other','html-vite']]){
  test('initialize '+framework+' without replacing scripts',async t=>{
    const path=await fixture(t)
    await writeFile(join(path,'package.json'),JSON.stringify({dependencies:{[dep]:'1'},scripts:{serve:'zmi serve'}}))
    await setup(path)
    assert.match(await readFile(join(path,'.storybook/main.js'),'utf8'),new RegExp(framework))
    const result=await inspect(path)
    assert.equal(result.story,true)
    assert.equal(result.command,'serve')
    await assert.rejects(setup(path))
  })
}
test('scan, cover duplicates and supplement stories without overwriting',async t=>{
  const root=await fixture(t)
  const code='<template><button :disabled="disabled">OK</button></template>'
  for(const n of ['A','B'])await writeFile(join(root,n+'.vue'),code)
  const manual=join(root,'A.stories.js')
  const source="import A from './A.vue'\nexport const Primary={}"
  await writeFile(manual,source)
  await symlink(join(root,'A.vue'),join(root,'C.vue'))
  const first=await library(root)
  assert.equal(first.items.length,2)
  assert.ok(first.items.every(i=>i.duplicate))
  assert.equal(first.items.filter(i=>i.covered).length,1)
  const result=await library(root,'generate')
  assert.equal(result.changed,2)
  assert.ok(result.items.every(i=>i.documented&&i.states.includes('Disabled')))
  assert.equal((await library(root,'generate')).changed,0)
  assert.equal(await readFile(manual,'utf8'),source)
  await writeFile(join(root,'B.vue'),code+'<!-- loading -->')
  assert.equal((await library(root,'generate','B.vue')).changed,1)
})
test('preserve existing Storybook config',async t=>{
  const path=await fixture(t)
  await mkdir(join(path,'.storybook'))
  await writeFile(join(path,'package.json'),'{}')
  await assert.rejects(setup(path))
  assert.equal(await readFile(join(path,'package.json'),'utf8'),'{}')
})

test('group by Storybook title, not shared imports, and never count docs as examples',async t=>{
  const root=await fixture(t)
  await writeFile(join(root,'Button.vue'),'<template>Go</template>')
  const entries={}
  for(const title of ['Base/Button','Navigation/Bar']){
    const file=title.split('/')[1]+'.stories.js'
    await writeFile(join(root,file),"import Button from './Button.vue'\nexport const Default={}")
    for(const type of ['story','docs']){
      const id=title.replace('/','-')+'--'+type
      entries[id]={id,type,title,name:'Default',importPath:'./'+file}
    }
  }
  await mkdir(join(root,'storybook-static'))
  await writeFile(join(root,'storybook-static/index.json'),JSON.stringify({entries}))
  const result=await library(root)
  assert.equal(result.origin,'build')
  assert.equal(result.items[0].stories.length,2)
  assert.equal(result.items[0].documented,true)
  assert.deepEqual(result.index,{total:4,titles:2,stories:2})
  assert.deepEqual(result.catalog.map(g=>[g.title,g.docs,g.examples.length,g.examples[0].path]),[
    ['Base/Button','Base-Button--docs',1,'Button.stories.js'],
    ['Navigation/Bar','Navigation-Bar--docs',1,'Bar.stories.js']
  ])
  const offline=await library(root,'components',undefined,'https://example.com')
  assert.equal(offline.origin,'build')
  assert.match(offline.warning,/实时索引/)
})

test('source fallback reads literal TS titles and display names without evaluating modules',async t=>{
  const root=await fixture(t)
  await writeFile(join(root,'Card.stories.ts'),[
    "throw Error('never execute project code')",
    "const meta = {title:'Cards/Course'} satisfies Meta",
    "export default meta",
    "export const Saved: Story = {name:'已收藏'}",
    "export function LongTitle(){}"
  ].join('\n'))
  await mkdir(join(root,'storybook-static'))
  await writeFile(join(root,'storybook-static/index.json'),'invalid')
  const result=await library(root)
  assert.equal(result.origin,'source')
  assert.equal(result.catalog[0].title,'Cards/Course')
  assert.deepEqual(result.catalog[0].examples.map(e=>e.name),['已收藏','Long Title'])
  assert.ok(result.warning)
})

test('live index takes priority over stale local builds and keeps real story IDs',async t=>{
  const root=await fixture(t)
  await mkdir(join(root,'storybook-static'))
  await writeFile(join(root,'storybook-static/index.json'),'{"entries":{}}')
  const {createServer}=await import('node:http')
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/index.json')
    res.end(JSON.stringify({entries:{a:{type:'story',id:'actual--id',name:'Default',title:'Gallery/Card'}}}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const result=await library(root,'components',undefined,'http://127.0.0.1:'+server.address().port)
  assert.equal(result.origin,'live')
  assert.equal(result.catalog[0].examples[0].id,'actual--id')
})

test('thumbnails are isolated by project and only indexed loopback previews can run',async t=>{
  const {DatabaseSync}=await import('node:sqlite')
  const {storyPreviews}=await import('./story-previews.js')
  const db=new DatabaseSync(':memory:')
  const previews=storyPreviews(()=>db)
  t.after(()=>{previews.close();db.close()})
  const job={child:true,url:'https://example.com'}
  previews.register('a',{origin:'live',catalog:[{examples:[{id:'demo'}]}]},job)
  await assert.rejects(previews.get('a','demo',job),/无效/)
  assert.deepEqual(await previews.get('a','other',job),{})
  db.prepare('INSERT INTO story_previews VALUES (?,?,?,?)').run('a','demo',Buffer.from([1,2,3]),JSON.stringify(['card.js','Default']))
  const fallback={origin:'source',catalog:[{examples:[{name:'Default',path:'card.js'}]}]}
  previews.register('a',fallback)
  assert.equal(fallback.catalog[0].examples[0].id,'demo')
  assert.deepEqual(await previews.get('b','demo'),{})
  assert.equal((await previews.get('a','demo')).image,'data:image/jpeg;base64,AQID')
  previews.remove('a')
  assert.deepEqual(await previews.get('a','demo'),{})
})
