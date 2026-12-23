#!/usr/bin/env node
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

function parseArgs(argv) {
  const options = {
    dir: null,
    host: "127.0.0.1",
    port: 4178,
    projectRoot: process.env.PROJECT_ROOT || process.cwd(),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--dir") options.dir = argv[++index]
    else if (arg.startsWith("--dir=")) options.dir = arg.slice("--dir=".length)
    else if (arg === "--host") options.host = argv[++index]
    else if (arg.startsWith("--host=")) options.host = arg.slice("--host=".length)
    else if (arg === "--port") options.port = Number(argv[++index])
    else if (arg.startsWith("--port=")) options.port = Number(arg.slice("--port=".length))
    else if (arg === "--project-root") options.projectRoot = argv[++index]
    else if (arg.startsWith("--project-root=")) options.projectRoot = arg.slice("--project-root=".length)
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function sendFile(request, response, filePath, statusCode = 200) {
  const stat = fs.statSync(filePath)
  response.writeHead(statusCode, {
    "content-type": MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    "content-length": stat.size,
  })
  if (request.method === "HEAD") response.end()
  else fs.createReadStream(filePath).pipe(response)
}

function createAppPreviewServer(outDir, resolveFile) {
  const resolvedOutDir = path.resolve(outDir)
  if (!fs.existsSync(resolvedOutDir)) throw new Error(`未找到静态导出目录：${resolvedOutDir}`)
  return http.createServer((request, response) => {
    if (!["GET", "HEAD"].includes(request.method || "")) {
      response.writeHead(405, { allow: "GET, HEAD" })
      response.end()
      return
    }
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`)
    const filePath = resolveFile(resolvedOutDir, url.pathname)
    if (filePath && fs.existsSync(filePath)) return sendFile(request, response, filePath)
    const notFound = path.join(resolvedOutDir, "404.html")
    if (fs.existsSync(notFound)) return sendFile(request, response, notFound, 404)
    response.writeHead(404)
    response.end()
  })
}

const options = parseArgs(process.argv.slice(2))
const projectRoot = path.resolve(options.projectRoot)
const staticExportDir = path.join(projectRoot, "static-export")
for (const file of ["lib/config.mjs", "scripts/serve.mjs"]) {
  if (!fs.existsSync(path.join(staticExportDir, file))) {
    throw new Error(`未找到静态导出模块文件：${path.join(staticExportDir, file)}`)
  }
}
const { outputDir } = await import(pathToFileURL(path.join(staticExportDir, "lib/config.mjs")).href)
const { resolveFile } = await import(pathToFileURL(path.join(staticExportDir, "scripts/serve.mjs")).href)
const dir = options.dir || outputDir
const projectName = path.basename(projectRoot).replace(/-web$/, "")

createAppPreviewServer(dir, resolveFile).listen(options.port, options.host, () => {
  console.log(`[静态导出] App 路由预览地址：http://${projectName}.cube.localhost:${options.port}/`)
  console.log(`[静态导出] 本机预览地址：http://${options.host}:${options.port}/`)
})
