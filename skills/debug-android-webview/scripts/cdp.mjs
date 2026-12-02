#!/usr/bin/env node
/**
 * Host-side helper for an Android WebView DevTools socket.
 *
 * Discovers the abstract socket, forwards it to 127.0.0.1:9222, and either
 * runs one CDP command or holds that single page session behind a localhost
 * HTTP shortcut API. One page socket is the only inspector on old WebView.
 */

import { execFile } from "node:child_process"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const STATE_DIR = "/tmp/webview-debug"
const SESSION_PATH = path.join(STATE_DIR, "session.json")
const PID_PATH = path.join(STATE_DIR, "serve.pid")
const LOG_PATH = path.join(STATE_DIR, "serve.log")
const FORWARD_PORT = 9222
const HTTP_HOST = "127.0.0.1"
const HTTP_PORT = 9333
const HTTP_BASE = `http://${HTTP_HOST}:${HTTP_PORT}`
const VALUE_LIMIT = 20000
const CONSOLE_LIMIT = 200

class CommandError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.extra = extra
  }
}

function fail(message, extra = {}) {
  throw new CommandError(message, extra)
}

function ok(payload) {
  console.log(JSON.stringify({ ok: true, ...payload }))
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true })
}

function readSession() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_PATH, "utf8"))
  } catch {
    return null
  }
}

function writeSession(session) {
  ensureStateDir()
  fs.writeFileSync(SESSION_PATH, JSON.stringify(session, null, 2))
}

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function adb(serial, args, timeout = 15000) {
  const prefix = serial ? ["-s", serial] : []
  try {
    const { stdout } = await execFileAsync("adb", [...prefix, ...args], {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    const stderr = error.stderr?.toString?.() ?? ""
    const detail = stderr.trim() || error.message
    throw new Error(detail)
  }
}

function parseDevices(text) {
  return text
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [serial, state] = line.split(/\s+/)
      return { serial, state }
    })
    .filter((device) => device.state === "device")
}

async function resolveSerial(requested) {
  if (requested) return requested
  const devices = parseDevices(await adb(null, ["devices"]))
  if (devices.length === 1) return devices[0].serial
  if (devices.length === 0) fail("No adb device is online. Start the emulator and launch the app, then attach again.")
  fail("More than one adb device is online. Re-run attach with --serial.", {
    devices: devices.map((device) => device.serial),
  })
}

/**
 * /proc/net/unix prints a leading @ for an abstract namespace socket.
 * adb localabstract takes the bind name without that character.
 */
export function parseSockets(procNetUnix) {
  const names = new Set()
  for (const line of procNetUnix.split("\n")) {
    const match = line.match(/@(chrome_devtools_remote|webview_devtools_remote_\S+)/)
    if (match) names.add(match[1])
  }
  return [...names]
}

function pidFromSocket(socketName) {
  const match = socketName.match(/(\d+)$/)
  return match ? match[1] : null
}

async function cmdline(serial, pid) {
  try {
    const raw = await adb(serial, ["shell", "cat", `/proc/${pid}/cmdline`], 5000)
    return raw.replace(/\0/g, " ").trim()
  } catch {
    return ""
  }
}

function wantsChrome(packageName) {
  return Boolean(packageName && packageName.includes("chrome") && !packageName.includes("webview"))
}

async function discoverSockets(serial, packageName, socketName) {
  const listed = parseSockets(await adb(serial, ["shell", "cat", "/proc/net/unix"]))
  if (socketName) {
    if (!listed.includes(socketName)) {
      fail(`Socket ${socketName} is not in /proc/net/unix.`, { sockets: listed })
    }
    return socketName
  }
  // Chrome for Android uses a fixed abstract socket, not the WebView pid socket.
  if (wantsChrome(packageName)) {
    if (listed.includes("chrome_devtools_remote")) return "chrome_devtools_remote"
    fail("Chrome is running but chrome_devtools_remote is not open. Open a page in Chrome and attach again.", {
      sockets: listed,
    })
  }
  const webviewSockets = listed.filter((name) => name.startsWith("webview_devtools_remote_"))
  if (webviewSockets.length === 0 && listed.includes("chrome_devtools_remote") && !packageName) {
    return "chrome_devtools_remote"
  }
  if (webviewSockets.length === 0) {
    fail(
      "No webview_devtools_remote socket. The app is not running, or WebView.setWebContentsDebuggingEnabled(true) was not called.",
      {
        sockets: listed,
      },
    )
  }

  if (!packageName) {
    if (webviewSockets.length === 1 && !listed.includes("chrome_devtools_remote")) return webviewSockets[0]
    fail("Several debug sockets are open. Re-run attach with --package or --socket.", { sockets: listed })
  }

  const checked = []
  for (const name of webviewSockets) {
    const pid = pidFromSocket(name)
    checked.push({ socket: name, pid, cmdline: pid ? await cmdline(serial, pid) : "" })
  }
  const matched = checked.filter((row) => row.cmdline.includes(packageName))
  if (matched.length === 1) return matched[0].socket
  if (matched.length > 1) {
    fail("Several sockets match that package. Re-run attach with --socket.", { sockets: matched })
  }
  const unreadable = checked.every((row) => !row.cmdline)
  if (unreadable && listed.length === 1) return listed[0]
  fail("No debug socket matches that package. Pass --socket if /proc/<pid>/cmdline is unreadable.", {
    sockets: checked,
  })
}

async function forwardSocket(serial, socketName) {
  try {
    await adb(serial, ["forward", "--remove", `tcp:${FORWARD_PORT}`], 5000)
  } catch {
    // A missing forward is the normal first-attach case.
  }
  await adb(serial, ["forward", `tcp:${FORWARD_PORT}`, `localabstract:${socketName}`])
}

async function listTargets() {
  const response = await fetch(`http://127.0.0.1:${FORWARD_PORT}/json`, {
    signal: AbortSignal.timeout(1000),
  })
  if (!response.ok) throw new Error(`GET /json returned ${response.status}`)
  const body = await response.json()
  if (!Array.isArray(body)) throw new Error("GET /json did not return a target list")
  return body
}

function pageTargets(targets) {
  return targets.filter((target) => {
    if (!target?.id || !target.webSocketDebuggerUrl) return false
    return !target.type || target.type === "page"
  })
}

function pickTarget(targets, { pageId, urlHint }) {
  const pages = pageTargets(targets)
  if (pageId) {
    const found = pages.find((target) => target.id === pageId)
    if (found) return found
  }
  if (urlHint) {
    const found = pages.filter((target) => `${target.url ?? ""} ${target.title ?? ""}`.includes(urlHint))
    if (found.length === 1) return found[0]
    if (found.length > 1) {
      fail("Several pages match --url.", { pages: found.map(summarizeTarget) })
    }
    fail("No page matches --url.", { pages: pages.map(summarizeTarget) })
  }
  if (pages.length === 1) return pages[0]
  fail("Several debuggable pages are open. Re-run attach with --url.", { pages: pages.map(summarizeTarget) })
}

function summarizeTarget(target) {
  return { id: target.id, url: target.url, title: target.title, type: target.type }
}

/**
 * /json may advertise a device-side host. The usable socket is the host
 * forward on 127.0.0.1, so the page id is the only part we keep.
 */
function localWsUrl(pageId) {
  return `ws://127.0.0.1:${FORWARD_PORT}/devtools/page/${pageId}`
}

function localFrontendUrl(target) {
  const original = target.devtoolsFrontendUrl
  if (!original) return null
  try {
    const url = new URL(original)
    url.searchParams.set("ws", `127.0.0.1:${FORWARD_PORT}/devtools/page/${target.id}`)
    return url.toString()
  } catch {
    return original
  }
}

async function deviceOnline(serial) {
  try {
    const state = (await adb(serial, ["get-state"], 3000)).trim()
    return state === "device"
  } catch {
    return false
  }
}

async function discover(options) {
  const serial = await resolveSerial(options.serial)
  const socketName = await discoverSockets(serial, options.packageName, options.socket)
  await forwardSocket(serial, socketName)
  let targets
  try {
    targets = await listTargets()
  } catch (error) {
    fail(`Forwarded ${socketName}, but /json did not answer. ${error.message}`, { socket: socketName })
  }
  const target = pickTarget(targets, options)
  const session = {
    serial,
    packageName: options.packageName ?? null,
    urlHint: options.urlHint ?? null,
    socket: socketName,
    port: FORWARD_PORT,
    pageId: target.id,
    url: target.url ?? null,
    title: target.title ?? null,
    wsUrl: localWsUrl(target.id),
    devtoolsFrontendUrl: localFrontendUrl(target),
  }
  writeSession(session)
  return session
}

async function sessionStillMatches(session) {
  if (!session?.pageId || !session.serial) return false
  if (!(await deviceOnline(session.serial))) return false
  try {
    const targets = await listTargets()
    return targets.some((target) => target.id === session.pageId)
  } catch {
    return false
  }
}

async function ensureSession(options = {}) {
  const saved = readSession()
  const merged = {
    serial: options.serial ?? saved?.serial,
    packageName: options.packageName ?? saved?.packageName,
    urlHint: options.urlHint ?? saved?.urlHint,
    socket: options.fresh ? options.socket : (options.socket ?? saved?.socket),
    pageId: options.fresh ? undefined : saved?.pageId,
  }
  if (!options.fresh && saved && (await sessionStillMatches(saved))) {
    return { session: saved, reused: true }
  }
  const session = await discover(merged)
  return { session, reused: false }
}

function messageText(data) {
  if (typeof data === "string") return data
  if (Buffer.isBuffer(data)) return data.toString("utf8")
  return null
}

function cdpOnce(wsUrl, method, params, timeoutMs = 10000) {
  if (typeof WebSocket !== "function") {
    return Promise.reject(new Error("This helper needs Node 22+ for the global WebSocket client."))
  }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      ws.close()
      finish(reject, new Error("CDP timed out. The page may still be loading, or another inspector owns it."))
    }, timeoutMs)

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    })
    ws.addEventListener("message", async (event) => {
      const text = messageText(event.data) ?? (event.data?.text ? await event.data.text() : null)
      if (!text) return
      const message = JSON.parse(text)
      if (message.id !== 1) return
      // Resolve before close. Node emits an error event from the close itself.
      finish(resolve, message)
      ws.close()
    })
    ws.addEventListener("error", () => {
      // A close also emits error. Only a failure before the handshake is a refused inspector.
      if (settled || ws.readyState !== WebSocket.CONNECTING) return
      finish(
        reject,
        new Error(
          "WebSocket failed before the handshake. Another inspector may already own this page. Run stop and close any DevTools tab on port 9222.",
        ),
      )
    })
  })
}

function formatEval(message) {
  if (message.error) {
    return { ok: false, error: message.error.message || JSON.stringify(message.error) }
  }
  const details = message.result?.exceptionDetails
  if (details) {
    return {
      ok: false,
      exception: details.exception?.description || details.text || JSON.stringify(details),
    }
  }
  const remote = message.result?.result ?? {}
  let value = remote.value
  let truncated = false
  if (typeof value === "string" && value.length > VALUE_LIMIT) {
    value = value.slice(0, VALUE_LIMIT)
    truncated = true
  }
  return { ok: true, type: remote.type, value, truncated }
}

async function holders() {
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${FORWARD_PORT}`, "-sTCP:ESTABLISHED"], {
      timeout: 3000,
    })
    return stdout.trim()
  } catch {
    return ""
  }
}

async function commandAttach(options) {
  const { session, reused } = await ensureSession(options)
  ok({
    reused,
    serial: session.serial,
    socket: session.socket,
    pageId: session.pageId,
    url: session.url,
    title: session.title,
    devtoolsFrontendUrl: session.devtoolsFrontendUrl,
  })
}

async function commandEval(expression, options) {
  if (!expression) fail("eval needs an expression.")
  const { session } = await ensureSession(options)
  let message
  try {
    message = await cdpOnce(session.wsUrl, "Runtime.evaluate", {
      expression,
      returnByValue: true,
    })
  } catch (error) {
    const openHolders = await holders()
    fail(error.message, openHolders ? { holders: openHolders } : {})
  }
  const formatted = formatEval(message)
  if (!formatted.ok) fail(formatted.exception || formatted.error)
  ok({ type: formatted.type, value: formatted.value, truncated: formatted.truncated })
}

async function commandPage(options) {
  await commandEval("JSON.stringify({readyState:document.readyState,href:location.href,title:document.title})", options)
}

function readPid() {
  try {
    return Number(fs.readFileSync(PID_PATH, "utf8"))
  } catch {
    return null
  }
}

async function serveHealthy() {
  const pid = readPid()
  if (!pidAlive(pid)) return false
  try {
    const response = await fetch(`${HTTP_BASE}/status`, { signal: AbortSignal.timeout(500) })
    return response.ok
  } catch {
    return false
  }
}

async function commandStop() {
  const pid = readPid()
  if (!pidAlive(pid)) {
    fs.rmSync(PID_PATH, { force: true })
    ok({ stopped: false })
    return
  }
  process.kill(pid, "SIGTERM")
  const started = Date.now()
  while (pidAlive(pid) && Date.now() - started < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (pidAlive(pid)) process.kill(pid, "SIGKILL")
  fs.rmSync(PID_PATH, { force: true })
  ok({ stopped: true })
}

async function commandStatus() {
  const session = readSession()
  const healthy = session ? await sessionStillMatches(session) : false
  ok({
    session,
    forwardHealthy: healthy,
    serve: (await serveHealthy()) ? HTTP_BASE : null,
  })
}

class HeldPage {
  constructor() {
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.consoleMessages = []
    this.dropped = 0
    this.healthy = false
    this.closing = false
    this.lastError = null
    this.session = null
  }

  connect(session) {
    this.session = session
    this.closing = false
    if (typeof WebSocket !== "function") {
      return Promise.reject(new Error("This helper needs Node 22+ for the global WebSocket client."))
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(session.wsUrl)
      this.ws = ws
      let settled = false
      const failConnect = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.ws = null
        ws.close()
        reject(error)
      }
      const timer = setTimeout(() => {
        failConnect(new Error("Timed out attaching the page socket."))
      }, 10000)
      ws.addEventListener("open", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.healthy = true
        this.lastError = null
        this.send("Console.enable", {}).catch(() => {})
        resolve()
      })
      ws.addEventListener("message", async (event) => {
        const text = messageText(event.data) ?? (event.data?.text ? await event.data.text() : null)
        if (!text) return
        this.onMessage(JSON.parse(text))
      })
      ws.addEventListener("error", () => {
        this.healthy = false
        this.lastError = "WebSocket failed. Another inspector may already own this page."
        failConnect(new Error(this.lastError))
      })
      ws.addEventListener("close", () => {
        if (ws !== this.ws) return
        this.healthy = false
        this.rejectPending("Page socket closed.")
        if (!this.closing) this.recover()
      })
    })
  }

  onMessage(message) {
    if (message.id && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)))
      else pending.resolve(message)
      return
    }
    if (message.method === "Console.messageAdded") {
      const entry = message.params?.message ?? {}
      this.consoleMessages.push({
        time: Date.now(),
        level: entry.level ?? null,
        text: entry.text ?? "",
        url: entry.url ?? null,
        line: entry.line ?? null,
      })
      if (this.consoleMessages.length > CONSOLE_LIMIT) {
        this.consoleMessages.shift()
        this.dropped += 1
      }
    }
    if (message.method === "Inspector.detached") {
      this.healthy = false
      this.lastError = message.params?.reason || "Inspector detached."
    }
  }

  send(method, params) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(this.lastError || "Page socket is not open. POST /reattach."))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error("CDP timed out."))
      }, 10000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async recover() {
    if (this.recovering) return
    this.recovering = true
    try {
      const { session } = await ensureSession({ fresh: true })
      await this.connect(session)
    } catch (error) {
      this.lastError = error.message
    } finally {
      this.recovering = false
    }
  }

  rejectPending(message) {
    for (const [, pending] of this.pending) pending.reject(new Error(message))
    this.pending.clear()
  }

  close() {
    this.closing = true
    this.rejectPending("Page socket closed.")
    const ws = this.ws
    // Drop the reference first so a late close from this socket cannot start recover after a new attach.
    this.ws = null
    ws?.close()
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > 65536) {
        reject(new Error("Body exceeds 64KB."))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

function expressionFromBody(raw, contentType) {
  if (!raw.trim()) return ""
  if ((contentType || "").includes("application/json")) {
    const parsed = JSON.parse(raw)
    return parsed.expression ?? ""
  }
  return raw
}

async function startHttp(page) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || "/", HTTP_BASE)
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" })
      response.end(JSON.stringify(body))
    }
    try {
      if (request.method === "GET" && url.pathname === "/status") {
        send(200, {
          ok: page.healthy,
          session: page.session,
          consoleCount: page.consoleMessages.length,
          dropped: page.dropped,
          error: page.lastError,
        })
        return
      }
      if (request.method === "GET" && url.pathname === "/console") {
        send(200, { ok: true, dropped: page.dropped, messages: page.consoleMessages })
        return
      }
      if (request.method === "GET" && url.pathname === "/page") {
        const message = await page.send("Runtime.evaluate", {
          expression: "JSON.stringify({readyState:document.readyState,href:location.href,title:document.title})",
          returnByValue: true,
        })
        send(200, formatEval(message))
        return
      }
      if (request.method === "POST" && url.pathname === "/eval") {
        const expression = expressionFromBody(await readBody(request), request.headers["content-type"])
        if (!expression) {
          send(400, { ok: false, error: "POST /eval needs an expression." })
          return
        }
        const message = await page.send("Runtime.evaluate", { expression, returnByValue: true })
        send(200, formatEval(message))
        return
      }
      if (request.method === "POST" && url.pathname === "/reattach") {
        page.close()
        const { session, reused } = await ensureSession({ fresh: true })
        await page.connect(session)
        send(200, { ok: true, reused, session })
        return
      }
      send(404, { ok: false, error: "Unknown route." })
    } catch (error) {
      send(500, { ok: false, error: error.message })
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(HTTP_PORT, HTTP_HOST, resolve)
  })
  fs.writeFileSync(PID_PATH, String(process.pid))
  return server
}

async function commandServe() {
  if (await serveHealthy()) {
    ok({ already: true, base: HTTP_BASE })
    return
  }
  if (process.env.CDP_SERVE_CHILD !== "1") {
    ensureStateDir()
    const logFd = fs.openSync(LOG_PATH, "a")
    const child = spawn(process.execPath, [SCRIPT_PATH, "serve"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, CDP_SERVE_CHILD: "1" },
    })
    fs.closeSync(logFd)
    child.unref()
    const started = Date.now()
    while (Date.now() - started < 15000) {
      if (await serveHealthy()) {
        ok({ base: HTTP_BASE, pid: child.pid })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    fail(`serve did not become healthy. See ${LOG_PATH}`)
  }

  const page = new HeldPage()
  const { session } = await ensureSession()
  await page.connect(session)
  await startHttp(page)
  console.log(JSON.stringify({ ok: true, base: HTTP_BASE, pid: process.pid }))
  const shutdown = () => {
    page.close()
    fs.rmSync(PID_PATH, { force: true })
    process.exit(0)
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
}

function parseArgs(argv) {
  const options = { fresh: false }
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === "--serial") {
      options.serial = next
      index += 1
    } else if (arg === "--package") {
      options.packageName = next
      index += 1
    } else if (arg === "--url") {
      options.urlHint = next
      index += 1
    } else if (arg === "--socket") {
      options.socket = next
      index += 1
    } else if (arg === "--fresh") {
      options.fresh = true
    } else if (arg === "--help" || arg === "-h") {
      options.help = true
    } else {
      positionals.push(arg)
    }
  }
  return { command: positionals[0], expression: positionals.slice(1).join(" "), options }
}

function help() {
  console.log(`Usage:
  cdp.mjs attach [--serial S] [--package P] [--url SUBSTRING] [--socket NAME] [--fresh]
  cdp.mjs page
  cdp.mjs eval <expression>
  cdp.mjs serve
  cdp.mjs stop
  cdp.mjs status
  cdp.mjs reattach

State: ${STATE_DIR}
One-shot commands close the page socket before exiting.
serve listens on ${HTTP_BASE} and is the only long-lived inspector.`)
}

async function main() {
  const { command, expression, options } = parseArgs(process.argv.slice(2))
  if (options.help || !command) {
    help()
    return
  }
  if (command === "serve") {
    await commandServe()
    if (process.env.CDP_SERVE_CHILD === "1") return
    process.exit(0)
  }
  if (command === "attach") await commandAttach(options)
  else if (command === "reattach") await commandAttach({ ...options, fresh: true })
  else if (command === "page") await commandPage(options)
  else if (command === "eval") await commandEval(expression, options)
  else if (command === "stop") await commandStop()
  else if (command === "status") await commandStatus()
  else if (command === "selftest") runSelfTest()
  else fail(`Unknown command ${command}`)
  // One-shot commands must not stay alive on an open socket. That socket is the only inspector.
  process.exit(0)
}

function runSelfTest() {
  const sockets = parseSockets("00000000: 00000002 00010000 0001 01 1 @webview_devtools_remote_42\n")
  if (sockets.length !== 1 || sockets[0] !== "webview_devtools_remote_42") {
    fail("parseSockets dropped or kept the abstract-namespace marker")
  }
  const ignored = parseSockets("chrome_devtools_remote\n@webview_devtools_remote_7 extra")
  if (ignored.join(",") !== "webview_devtools_remote_7") fail("parseSockets matched the wrong token")
  const chrome = parseSockets("@chrome_devtools_remote\n")
  if (chrome.join(",") !== "chrome_devtools_remote") fail("parseSockets missed the Chrome socket")
  ok({ selftest: true })
}

main().catch((error) => {
  const extra = error instanceof CommandError ? error.extra : {}
  console.error(JSON.stringify({ ok: false, error: error.message, ...extra }))
  process.exit(1)
})
