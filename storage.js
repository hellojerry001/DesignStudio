import { listenMcp } from "./mcp-bridge.js"
import { registerProjects } from './projects.js'
import { mkdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function registerFolder(ctx) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const directory = join(home, 'storages', 'design-studio')
  let db
  function database() {
    if (db) return db
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const connection = new DatabaseSync(join(directory, 'studio.db'))
    try {
      connection.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      db = connection
      return db
    } catch (error) {
      connection.close()
      throw error
    }
  }

  const dispose = ctx.webServer.register({
    kind: 'exact',
    path: '/design-studio/folder',
    auth: 'required',
    async handler(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      const reply = (status, data) => {
        res.statusCode = status
        res.end(JSON.stringify(data))
      }
      try {
        if (req.method === 'GET') {
          const row = database().prepare('SELECT value FROM settings WHERE key = ?').get('folder')
          return reply(200, { path: row?.value ?? '' })
        }
        if (req.method !== 'PUT') {
          res.setHeader('Allow', 'GET, PUT')
          return reply(405, {})
        }
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415, {})
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += chunk
          if (body.length > 16384) return reply(413, {})
        }
        let path
        try {
          path = JSON.parse(body)?.path
          if (typeof path !== 'string' || !isAbsolute(path) || !(await stat(path)).isDirectory()) {
            return reply(400, {})
          }
        } catch {
          return reply(400, {})
        }
        database().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('folder', path)
        reply(200, { path })
      } catch {
        reply(500, {})
      }
    },
  })
  const closeProjects = registerProjects(ctx, database, directory)
  const stopMcp = listenMcp(directory, closeProjects.execute, closeProjects.board)
  return () => {
    stopMcp()
    closeProjects()
    dispose()
    db?.close()
  }
}
