#!/usr/bin/env node
/**
 * TCP forwarder for an Android emulator Chrome proxy.
 *
 * The emulator reaches this process at 10.0.2.2:18081. The process dials
 * 127.0.0.1:<upstream>, because the host proxy accepts a localhost client and
 * closes the same tunnel when the client is the emulator.
 */

import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const STATE_DIR = "/tmp/webview-debug"
const PID_PATH = path.join(STATE_DIR, "proxy-forward.pid")
const LOG_PATH = path.join(STATE_DIR, "proxy-forward.log")
const LISTEN_HOST = "127.0.0.1"
const LISTEN_PORT = 18081

function fail(message) {
  console.error(JSON.stringify({ ok: false, error: message }))
  process.exit(1)
}

function ok(payload) {
  console.log(JSON.stringify({ ok: true, ...payload }))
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

function readPid() {
  try {
    return Number(fs.readFileSync(PID_PATH, "utf8"))
  } catch {
    return null
  }
}

function parseArgs(argv) {
  const options = {}
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--upstream") {
      options.upstream = Number(argv[index + 1])
      index += 1
    } else if (arg === "--help" || arg === "-h") {
      options.help = true
    } else {
      positionals.push(arg)
    }
  }
  return { command: positionals[0] || "start", options }
}

function help() {
  console.log(`Usage:
  proxy-forward.mjs start --upstream <port>
  proxy-forward.mjs stop

Listens on ${LISTEN_HOST}:${LISTEN_PORT} and dials 127.0.0.1:<upstream>.
Chrome in the emulator must use http://10.0.2.2:${LISTEN_PORT}, not the upstream port.`)
}

function listenOpen() {
  return new Promise((resolve) => {
    const socket = net.connect(LISTEN_PORT, LISTEN_HOST)
    const finish = (open) => {
      socket.destroy()
      resolve(open)
    }
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function logLine(line) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`)
}

function pipe(from, to) {
  from.on("data", (chunk) => {
    if (to.writable) to.write(chunk)
  })
  from.on("error", () => to.destroy())
  from.on("close", () => to.destroy())
}

function startServer(upstream) {
  const server = net.createServer((socket) => {
    let header = Buffer.alloc(0)
    let logged = false
    const upstreamSocket = net.connect(upstream, "127.0.0.1")
    socket.on("data", (chunk) => {
      if (!logged) {
        header = Buffer.concat([header, chunk])
        const text = header.toString("utf8")
        const end = text.indexOf("\r\n")
        if (end !== -1) {
          logged = true
          logLine(text.slice(0, end))
        }
      }
      if (upstreamSocket.writable) upstreamSocket.write(chunk)
    })
    pipe(upstreamSocket, socket)
    socket.on("error", () => upstreamSocket.destroy())
    socket.on("close", () => upstreamSocket.destroy())
    upstreamSocket.on("error", () => socket.destroy())
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(LISTEN_PORT, LISTEN_HOST, () => {
      fs.writeFileSync(PID_PATH, String(process.pid))
      logLine(`listening ${LISTEN_HOST}:${LISTEN_PORT} -> 127.0.0.1:${upstream}`)
      resolve(server)
    })
  })
}

async function commandStart(upstream) {
  if (!Number.isInteger(upstream) || upstream < 1 || upstream > 65535) {
    fail("start needs --upstream <port>")
  }
  if (await listenOpen()) {
    ok({ already: true, listen: `${LISTEN_HOST}:${LISTEN_PORT}`, upstream })
    process.exit(0)
  }
  if (process.env.PROXY_FORWARD_CHILD !== "1") {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const logFd = fs.openSync(LOG_PATH, "a")
    const child = spawn(process.execPath, [SCRIPT_PATH, "start", "--upstream", String(upstream)], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, PROXY_FORWARD_CHILD: "1" },
    })
    fs.closeSync(logFd)
    child.unref()
    const started = Date.now()
    while (Date.now() - started < 5000) {
      if (await listenOpen()) {
        ok({ listen: `${LISTEN_HOST}:${LISTEN_PORT}`, upstream, pid: child.pid })
        process.exit(0)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    fail(`forwarder did not listen. See ${LOG_PATH}`)
  }
  await startServer(upstream)
  const shutdown = () => {
    fs.rmSync(PID_PATH, { force: true })
    process.exit(0)
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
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

const { command, options } = parseArgs(process.argv.slice(2))
if (options.help || command === "help") {
  help()
} else if (command === "start") {
  commandStart(options.upstream).catch((error) => fail(error.message))
} else if (command === "stop") {
  commandStop().catch((error) => fail(error.message))
} else {
  fail(`Unknown command ${command}`)
}
