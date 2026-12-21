import path from 'node:path'
import { createServer } from 'vite'

export async function serveFrontend(apiUrl) {
  const server = await createServer({
    root: path.resolve(import.meta.dirname, '..'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, proxy: { '/api': apiUrl } },
  })
  try {
    await server.listen()
    return server
  } catch (error) {
    await server.close()
    throw error
  }
}
