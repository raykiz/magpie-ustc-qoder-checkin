import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { cdpPort, readChromeCdpCookies } from "./chrome-cdp.mjs"
import { readChromeCookies } from "./chrome-cookies.mjs"

export const COOKIE_FILE_NAME = "ustc-qoder-cookie.txt"
export const COOKIE_ENV = "USTC_QODER_COOKIE"

export function cookieFilePath(directory) {
  return join(directory, COOKIE_FILE_NAME)
}

export function cookieHeaderFromObject(cookies) {
  return Object.entries(cookies ?? {})
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

export function normaliseCookieHeader(raw) {
  if (typeof raw !== "string") return null
  let text = raw.trim().replace(/^cookie\s*:\s*/i, "")
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1)
  }
  const parts = text
    .split(/[;\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (!parts.length) return null
  if (
    !parts.some((part) => part.startsWith("qseat_sid=")) ||
    !parts.some((part) => part.startsWith("qseat_csrf="))
  ) {
    return null
  }
  return parts.join("; ")
}

function readManualCookie(directory, env) {
  if (env[COOKIE_ENV]?.trim()) return normaliseCookieHeader(env[COOKIE_ENV])

  const path = cookieFilePath(directory)
  if (!existsSync(path)) return null
  try {
    return normaliseCookieHeader(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

function manualCookieHint(directory) {
  return `可把 Cookie 写入 ${cookieFilePath(directory)}，或设置环境变量 ${COOKIE_ENV}`
}

/**
 * Return a Cookie header for tokenworks.ustc.edu.cn.
 *
 * Explicit overrides win on every platform. Otherwise macOS reads Chrome's
 * local cookie database; Windows uses the dedicated Chrome profile via CDP.
 */
export async function getUstcCookieHeader({
  directory,
  platform = process.platform,
  env = process.env,
}) {
  if (!directory) throw new Error("缺少 Magpie 配置目录，无法查找 USTC 登录 Cookie")

  const manual = readManualCookie(directory, env)
  if (manual) return manual

  if (platform === "darwin") {
    try {
      const { cookies } = readChromeCookies()
      return cookieHeaderFromObject(cookies)
    } catch (error) {
      throw new Error(`${error?.message ?? error}；${manualCookieHint(directory)}`)
    }
  }

  if (platform === "win32") {
    let cdpError = null
    try {
      const { cookies } = await readChromeCdpCookies({ port: cdpPort(env) })
      if (cookies.qseat_sid && cookies.qseat_csrf) return cookieHeaderFromObject(cookies)
      cdpError = new Error("CDP 已连接，但其中没有 USTC 登录 Cookie")
    } catch (error) {
      cdpError = error
    }
    throw new Error(
      `Windows 上还没有可用的 USTC 登录。请点击「打开 USTC 任务页」在专用 Chrome 中登录，` +
        `或${manualCookieHint(directory)}。` +
        (cdpError ? `（Chrome CDP：${cdpError.message ?? cdpError}）` : ""),
    )
  }

  throw new Error(`此平台尚不支持自动读取 Chrome Cookie；${manualCookieHint(directory)}`)
}

export const _internal = { readManualCookie }
