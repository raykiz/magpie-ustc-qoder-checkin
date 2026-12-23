import { execFileSync } from "node:child_process"
import { createDecipheriv, pbkdf2Sync } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

const CHROME_ROOT = join(homedir(), "Library", "Application Support", "Google", "Chrome")
const SAFE_STORAGE_SERVICE = "Chrome Safe Storage"
const SAFE_STORAGE_ACCOUNT = "Chrome"

function candidateCookieDatabases() {
  const files = []
  const profiles = ["Default"]
  try {
    for (const entry of readdirSync(CHROME_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("Profile ")) profiles.push(entry.name)
    }
  } catch {
    // Chrome not installed or no profile directory: the error below says so.
  }
  for (const profile of profiles) {
    for (const relative of [
      join(profile, "Cookies"),
      join(profile, "Network", "Cookies"),
    ]) {
      const path = join(CHROME_ROOT, relative)
      if (existsSync(path)) files.push(path)
    }
  }
  return files
}

function chromeSafeStorageKey() {
  let password
  try {
    password = execFileSync(
      "security",
      ["find-generic-password", "-w", "-s", SAFE_STORAGE_SERVICE, "-a", SAFE_STORAGE_ACCOUNT],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).replace(/\r?\n$/, "")
  } catch {
    throw new Error("无法读取 Chrome Safe Storage；请允许终端/插件访问钥匙串，或在 Chrome 中重新登录")
  }
  return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1")
}

function decryptValue(encrypted, key, hasIntegrityCheck) {
  if (!encrypted?.length) return ""
  const bytes = Buffer.from(encrypted)
  if (bytes.subarray(0, 3).toString("ascii") !== "v10") return ""
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    let plain = Buffer.concat([decipher.update(bytes.subarray(3)), decipher.final()])
    if (hasIntegrityCheck) plain = plain.subarray(32)
    return plain.toString("utf8")
  } catch {
    throw new Error("无法解密 Chrome 登录 Cookie；请先在 Chrome 中重新登录 Qoder 签到页")
  }
}

function cookiesFromDatabase(path, domain, key) {
  const db = new Database(path, { readonly: true })
  try {
    let version = 0
    try {
      const row = db.query("SELECT value FROM meta WHERE key = ?").get("version")
      version = Number(row?.value) || 0
    } catch {
      // Older Chromium has no meta table; its cookies have no domain hash.
    }

    let rows
    try {
      rows = db.query(
        "SELECT host_key, path, name, value, encrypted_value FROM cookies WHERE host_key = ? OR host_key = ? OR host_key LIKE ?",
      ).all(domain, `.${domain}`, `%.${domain}`)
    } catch {
      rows = []
    }
    const out = {}
    for (const row of rows) {
      // Chromium cookies for a host use host_key without a leading dot on
      // modern Chrome, but keep both forms in case a profile was migrated.
      if (row.host_key !== domain && row.host_key !== `.${domain}` && !row.host_key.endsWith(`.${domain}`)) continue
      if (!row.path?.startsWith("/qoder")) continue
      const value = row.value || decryptValue(row.encrypted_value, key, version >= 24)
      if (value) out[row.name] = value
    }
    return out
  } finally {
    db.close()
  }
}

export function readChromeCookies({
  domain = "tokenworks.ustc.edu.cn",
  cookieFile,
  verbose = false,
} = {}) {
  const databases = cookieFile ? [cookieFile] : candidateCookieDatabases()
  if (!databases.length) {
    throw new Error("找不到 Chrome Cookie 数据库；请先安装 Chrome 并登录 Qoder 签到页")
  }

  let key
  for (const path of databases) {
    try {
      // Avoid asking Keychain for a key when this profile has no Qoder cookie.
      const probe = new Database(path, { readonly: true })
      let hasRows = false
      try {
        hasRows = probe.query("SELECT 1 FROM cookies WHERE host_key LIKE ? LIMIT 1").get(`%${domain}`) != null
      } finally {
        probe.close()
      }
      if (!hasRows) continue
      key ??= chromeSafeStorageKey()
      const cookies = cookiesFromDatabase(path, domain, key)
      if (cookies.qseat_sid && cookies.qseat_csrf) {
        if (verbose) console.error(`using Chrome cookie profile: ${path}`)
        return { cookies, source: path }
      }
    } catch (error) {
      if (verbose) console.error(`Chrome cookie profile ${path}: ${error?.message ?? error}`)
    }
  }

  throw new Error("Chrome 中没有可用的 Qoder 签到登录 Cookie；请登录 https://tokenworks.ustc.edu.cn/qoder/")
}

export const _internal = { candidateCookieDatabases, decryptValue }
