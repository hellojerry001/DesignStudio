import {catalog} from './studio-skills.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function createStarter(root, name, type, {storybook=true, guidance=true}={}) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || !['pc','mobile'].includes(type)) throw Error('请使用小写英文或数字开头，可包含 - 和 _，最多 64 位')
  const directory = join(root, name)
  await mkdir(directory)
  if(storybook) await mkdir(join(directory, '.storybook'))
  const files = {
    'package.json': JSON.stringify({ name, private:true, type:'module',
      scripts:{ dev:'vite --host 127.0.0.1', build:'vite build', storybook:'storybook dev --host 127.0.0.1 --no-open --port 6006 --exact-port', 'build-storybook':'storybook build' },
      devDependencies:{ vite:'7.3.8', storybook:'10.6.10', '@storybook/html-vite':'10.6.10', '@storybook/addon-docs':'10.6.10' }
    },null,2),
    '.gitignore':'node_modules/\ndist/\nstorybook-static/\n',
    '.storybook/main.js':"export default { framework:'@storybook/html-vite', addons:['@storybook/addon-docs'], stories:['../**/*.stories.@(js|jsx|ts|tsx|mjs)'] }",
    'tokens.css':':root{--brand:#2461ce;--radius:10px;--space:16px}',
    'button.js':`import './tokens.css'
export function button(label, disabled=false) {
  const el=document.createElement('button')
  el.textContent=label
  el.disabled=disabled
  el.style.cssText='padding:12px var(--space);background:var(--brand);color:white;border:none;border-radius:var(--radius);font-size:16px'
  if(disabled) el.style.opacity='.45'
  return el
}`,
    'Button.stories.js':`import {button} from './button.js'
export default {title:'Components/Button', tags:['autodocs'], render:({label,disabled})=>button(label,disabled)}
export const Primary={args:{label:'继续',disabled:false}}
export const Disabled={args:{label:'继续',disabled:true}}`,
    'Tokens.stories.js':`import './tokens.css'
export default {title:'Foundations/Tokens'}
export const Base={render:()=>{
  const el=document.createElement('div')
  el.style.cssText='background:var(--brand);padding:var(--space);border-radius:var(--radius);color:white'
  el.textContent=['--brand','--space','--radius'].map(k=>k+' '+getComputedStyle(document.documentElement).getPropertyValue(k)).join(' · ')
  return el
}}`,
    'index.html':`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title>
<style>body{background:#f3f6fa;font:16px system-ui;margin:0;color:#192338}main{max-width:${type==='mobile'?'430px':'1120px'};margin:auto;padding:var(--space);background:white;min-height:100vh;box-sizing:border-box}button{width:${type==='mobile'?'100%':'auto'}}</style>
<main><p>${type==='mobile'?'移动端':'PC 端'} · 示例项目</p><h1>${name}</h1></main>
<script type="module">import {button} from './button.js';const next=button('开始体验');next.onclick=()=>next.textContent='准备好了';document.querySelector('main').append(next)</script></html>`
  }
  if(!storybook){
    const pkg=JSON.parse(files['package.json'])
    delete pkg.scripts.storybook
    delete pkg.scripts['build-storybook']
    pkg.devDependencies={vite:pkg.devDependencies.vite}
    files['package.json']=JSON.stringify(pkg,null,2)
    for(const file of Object.keys(files)) if(file.startsWith('.storybook/')||file.endsWith('.stories.js')) delete files[file]
  }
  if(guidance){
    await mkdir(join(directory,'.agents/skills/design-development'),{recursive:true})
    files['AGENTS.md']=[
      '# '+name,
      '这是使用 Vite 和原生 HTML 的'+(type==='mobile'?'移动端':'PC 端')+'项目。入口为 index.html，使用 npm run dev 本地预览。',
      '先阅读 tokens.css 和 button.js，复用现有变量与组件。页面开发遵循 .agents/skills/design-development/SKILL.md。',
      storybook?'运行 npm run storybook 查看组件和设计变量，组件改动时同步维护示例。':'',
    ].join('\n')
    files['.agents/skills/design-development/SKILL.md']=catalog[0].body
  }
  for(const [file,content] of Object.entries(files)) await writeFile(join(directory,file),content,{flag:'wx'})
  return directory
}
