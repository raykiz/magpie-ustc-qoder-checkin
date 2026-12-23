import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const DEFAULT_CDP_PORT = 9223
export const CHROME_PROFILE_DIR = "ustc-qoder-chrome-profile"

export function cdpPort(env = process.env) {
  const value = Number(env.USTC_QODER_CDP_PORT)
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_CDP_PORT
}

export function chromeProfileDirectory(directory) {
  return join(directory, CHROME_PROFILE_DIR)
}

function envValue(env, name) {
  if (env[name] !== undefined) return env[name]
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

export function findChromeExecutable({ platform = process.platform, env = process.env } = {}) {
  if (platform === "darwin") {
    for (const candidate of [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    ]) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  if (platform === "win32") {
    const roots = [
      envValue(env, "PROGRAMFILES"),
      envValue(env, "PROGRAMFILES(X86)"),
      envValue(env, "LOCALAPPDATA"),
    ].filter(Boolean)
    for (const root of roots) {
      const candidate = join(root, "Google", "Chrome", "Application", "chrome.exe")
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function cookiesFromCdp(cookies, domain = "tokenworks.ustc.edu.cn") {
  const out = {}
  for (const cookie of cookies ?? []) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") continue
    const host = String(cookie.domain ?? "").replace(/^\./, "")
    if (host !== domain && !host.endsWith(`.${domain}`)) continue
    if (!String(cookie.path ?? "").startsWith("/qoder")) continue
    if (cookie.value) out[cookie.name] = cookie.value
  }
  return out
}

async function fetchJson(url, fetchImpl, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function cdpVersion({ port = cdpPort(), fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const version = await fetchJson(`http://127.0.0.1:${port}/json/version`, fetchImpl, timeoutMs)
  if (!version?.webSocketDebuggerUrl) throw new Error("Chrome 调试端口没有返回 webSocketDebuggerUrl")
  return version
}

async function cdpCommand(webSocketDebuggerUrl, method, params = {}, timeoutMs = 5000) {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl)
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {}
      if (error) reject(error)
      else resolve(result)
    }
    const timer = setTimeout(() => finish(new Error(`Chrome CDP ${method} 超时`)), timeoutMs)
    timer.unref?.()

    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: 1, method, params }))
    })
    socket.addEventListener("message", (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== 1) return
      if (message.error) {
        finish(new Error(message.error.message ?? JSON.stringify(message.error)))
        return
      }
      finish(null, message.result)
    })
    socket.addEventListener("error", () => finish(new Error("Chrome CDP WebSocket 连接失败")))
  })
}

export async function readChromeCdpCookies({
  port = cdpPort(),
  domain = "tokenworks.ustc.edu.cn",
  fetchImpl = fetch,
} = {}) {
  const version = await cdpVersion({ port, fetchImpl })
  const result = await cdpCommand(version.webSocketDebuggerUrl, "Storage.getCookies")
  return {
    cookies: cookiesFromCdp(result?.cookies, domain),
    source: `chrome-cdp:${port}`,
  }
}

async function waitForCdp(port, fetchImpl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await cdpVersion({ port, fetchImpl, timeoutMs: 750 })
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  throw lastError ?? new Error("Chrome CDP 端口未就绪")
}

/**
 * Launch Chrome with a dedicated profile and a loopback-only DevTools port.
 * Cookies are read through CDP instead of trying to decrypt Windows
 * App-Bound-encrypted cookie values. The user signs in in this window once.
 */
export async function launchChromeForUstcLogin({
  directory,
  url,
  platform = process.platform,
  env = process.env,
  fetchImpl = fetch,
}) {
  const executable = findChromeExecutable({ platform, env })
  if (!executable) throw new Error("找不到 Google Chrome，请先安装 Chrome 或设置其安装路径")
  if (!url) throw new Error("缺少要打开的 USTC 页面地址")

  const port = cdpPort(env)
  const profile = chromeProfileDirectory(directory)
  await mkdir(profile, { recursive: true })

  const child = spawn(
    executable,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      url,
    ],
    { detached: true, stdio: "ignore" },
  )
  child.on("error", () => {})
  child.unref()

  const version = await waitForCdp(port, fetchImpl)
  return { port, profile, browser: version.Browser ?? "Chrome" }
}

export const _internal = { fetchJson, waitForCdp, cdpCommand }
