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
