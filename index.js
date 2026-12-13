import { registerUpdates } from './updates.js'
import { registerFolder } from './storage.js'
import { versions } from './runtime.js'

export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(() => registerUpdates(ctx), 'design-studio: plugin updates')
  ctx.effect(() => registerFolder(ctx), 'design-studio: folder storage')
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/design-studio/runtime',
      auth: 'required',
      async handler(req, res) {
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.setHeader('Allow', 'GET')
          return res.end()
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          node: process.versions.node,
          tools: await versions(),
        }))
      },
    })
    return () => dispose()
  }, 'design-studio: runtime')
}
