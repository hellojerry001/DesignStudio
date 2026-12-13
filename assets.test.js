import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,mkdir,rm,writeFile,readFile,realpath,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {initializeAssets,assets,systems} from './assets.js'
import {templateStore} from './templates.js'
import {library} from './library.js'
import {inspect} from './projects.js'

async function fixture(t){
 const root=await realpath(await mkdtemp(join(tmpdir(),'asset-loop-')))
 const db=new DatabaseSync(':memory:')
 t.after(()=>{db.close();return rm(root,{recursive:true,force:true})})
 async function make(name,system='pc'){
   const path=join(root,name)
   await mkdir(join(path,'src/components'),{recursive:true})
   await initializeAssets(db,path,system,name)
   return path
 }
 async function review(path){
   const {diff,v}=await assets(db,path,'assets')
   for(const d of diff)await assets(db,path,'review',{...d,state:'通过'})
   return {v,hashes:diff.map(d=>d.hash)}
 }
 return {root,db,make,review}
}
test('two contributions, isolation, upgrade, rollback and conflict',async t=>{
 const {db,make,review}=await fixture(t)
 const a=await make('a'),old=await make('old')
 const file='/src/components/Chip.vue',token='/src/tokens.css'
 await writeFile(a+file,'<template><button :disabled="disabled">Chip</button></template>')
 await writeFile(a+token,':root{--x:red}')
 await writeFile(a+'/src/order.vue','private')
 await library(a,'generate')
 await assets(db,a,'publish',await review(a))
 const b=await make('b')
 assert.match(await readFile(b+file,'utf8'),/Chip/)
 assert.match(await readFile(b+'/src/components/Chip.studio.stories.js','utf8'),/Disabled/)
 await assert.rejects(readFile(b+'/src/order.vue'))
 await writeFile(b+token,':root{--x:blue}')
 await assets(db,b,'publish',await review(b))
 assert.equal(systems(db).length,2)
 assert.match(await readFile(await make('c')+token,'utf8'),/blue/)
 await assert.rejects(readFile(await make('d','mobile')+token))
 await assets(db,old,'upgrade',{v:2})
 await assets(db,old,'rollback')
 await assert.rejects(readFile(old+file))
 await writeFile(a+token,':root{--x:green}')
 await assert.rejects(assets(db,a,'upgrade',{v:2}),/冲突/)
 assert.match(await readFile(a+token,'utf8'),/green/)
})
test('stale approvals, links and private dependencies cannot publish',async t=>{
 const {db,make,review}=await fixture(t)
 const a=await make('a')
 const file=a+'/src/components/Card.vue'
 await writeFile(file,'<template>One</template>')
 const approval=await review(a)
 await writeFile(file,'<template>Two</template>')
 await assert.rejects(assets(db,a,'publish',approval))
 await writeFile(file,"<script>import orders from '../api/orders'</script>")
 await assert.rejects(assets(db,a,'publish',await review(a)),/未纳入/)
 await symlink(file,a+'/src/components/Copy.vue')
 assert.equal((await assets(db,a,'assets')).diff.length,1)
 assert.equal(systems(db).length,0)
})
test('re-templated ZMI apps receive fresh identity',async t=>{
 const {root,db,make}=await fixture(t)
 const a=await make('a')
 await writeFile(a+'/package.json',JSON.stringify({name:'a',scripts:{serve:'zmi serve'}}))
 await writeFile(a+'/zmi.config.js',"module.exports={\n appId: 'a',\n port:Number(process.env.DSH_ZMI_PORT || 8200)}")
 await writeFile(a+'/publish.json','{"appKey":"a"}')
 await writeFile(a+'/.pb-scaffold.json','{"portStart":8200}')
 const store=templateStore(db,join(root,'data'),inspect)
 const t1=await store.add({name:'test',source:a,scope:'team',device:'mobile',kind:'local',version:'1'})
 const b=await store.create(root,'next',t1.id)
 assert.match(await readFile(b+'/zmi.config.js','utf8'),/appId: "next"/)
 assert.equal(JSON.parse(await readFile(b+'/publish.json')).appKey,'next')
})
test('existing unchanged dependencies can be nominated without editing',async t=>{
 const {db,root,make,review}=await fixture(t)
 await writeFile(root+'/tokens.css',':root{--x:red}')
 await initializeAssets(db,root,'pc','pc')
 await assets(db,root,'nominate',{k:'tokens.css'})
 await assets(db,root,'publish',await review(root))
 assert.equal(await readFile(await make('copy')+'/tokens.css','utf8'),':root{--x:red}')
})
