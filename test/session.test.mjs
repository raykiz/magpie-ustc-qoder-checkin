import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cookieHeaderFromObject,
  cookieFilePath,
  getUstcCookieHeader,
  normaliseCookieHeader,
} from "../lib/ustc-session.mjs"
import { cookiesFromCdp, findChromeExecutable } from "../lib/chrome-cdp.mjs"

test("normalises pasted Cookie headers in either format", () => {
  expect(normaliseCookieHeader("qseat_sid=abc; qseat_csrf=def")).toBe(
    "qseat_sid=abc; qseat_csrf=def",
  )
  expect(normaliseCookieHeader("Cookie: qseat_sid=abc;\nqseat_csrf=def")).toBe(
    "qseat_sid=abc; qseat_csrf=def",
  )
  expect(normaliseCookieHeader("qseat_sid=abc")).toBeNull()
})

test("uses an explicit Cookie file on Windows without touching CDP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ustc-session-test-"))
  try {
    await writeFile(cookieFilePath(directory), "qseat_sid=from-file; qseat_csrf=csrf-file\n")
    const header = await getUstcCookieHeader({
      directory,
      platform: "win32",
      env: {},
    })
    expect(header).toBe("qseat_sid=from-file; qseat_csrf=csrf-file")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("an explicit Cookie environment variable overrides Chrome sources on every platform", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ustc-session-test-"))
  try {
    const header = await getUstcCookieHeader({
      directory,
      platform: "linux",
      env: { USTC_QODER_COOKIE: "qseat_sid=env; qseat_csrf=csrf-env" },
    })
    expect(header).toBe("qseat_sid=env; qseat_csrf=csrf-env")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("filters CDP cookies to the USTC host and /qoder path", () => {
  const cookies = cookiesFromCdp(
    [
      { name: "qseat_sid", value: "sid", domain: "tokenworks.ustc.edu.cn", path: "/qoder" },
      { name: "qseat_csrf", value: "csrf", domain: ".tokenworks.ustc.edu.cn", path: "/qoder" },
      { name: "qseat_sid", value: "wrong-path", domain: "tokenworks.ustc.edu.cn", path: "/" },
      { name: "other", value: "other", domain: "example.com", path: "/qoder" },
    ],
  )
  expect(cookies).toEqual({ qseat_sid: "sid", qseat_csrf: "csrf" })
  expect(cookieHeaderFromObject(cookies)).toBe("qseat_sid=sid; qseat_csrf=csrf")
})

test("finds a per-user Chrome executable under LOCALAPPDATA on Windows", async () => {
  const root = await mkdtemp(join(tmpdir(), "ustc-chrome-path-test-"))
  try {
    const app = join(root, "Google", "Chrome", "Application")
    await mkdir(app, { recursive: true })
    const exe = join(app, "chrome.exe")
    await writeFile(exe, "")
    expect(findChromeExecutable({ platform: "win32", env: { LOCALAPPDATA: root } })).toBe(exe)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
