import { readFileSync } from "node:fs"
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { claimUstcCampusCard } from "./ustc-qoder.mjs"
import { getUstcCookieHeader } from "./ustc-session.mjs"

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const RETRY_STALE_MS = 10 * 60 * 1000
const TIMER_SYMBOL = Symbol.for("magpie-ustc-qoder-checkin.card-timer")

export const CARD_SLOTS = Object.freeze([
  { id: "lunch", label: "12:30", minute: 12 * 60 + 30 },
  { id: "dinner", label: "18:00", minute: 18 * 60 },
])

export function beijingClock(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS)
  return {
    date: shifted.toISOString().slice(0, 10),
    minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  }
}

export function dueCardSlots(now = new Date()) {
  const { minute } = beijingClock(now)
  return CARD_SLOTS.filter((slot) => minute >= slot.minute)
}

export function cardAttemptPath(directory, date, slot) {
  return join(directory, "ustc-qoder-card", `${date}-${slot.id}.json`)
}

async function reserveSlot(path, now) {
  try {
    const handle = await open(path, "wx")
    try {
      await handle.writeFile(
        JSON.stringify({ state: "running", startedAt: now.toISOString() }),
      )
    } finally {
      await handle.close()
    }
    return true
  } catch (error) {
    if (error?.code !== "EEXIST") throw error

    // A CLI host or a previous app process can be stopped between the
    // reservation and the result. After the stale window, try that slot
    // again exactly once. A completed file (it has `outcome`) is final.
    try {
      const info = await stat(path)
      const content = JSON.parse(await readFile(path, "utf8"))
      if (content.outcome || Date.now() - info.mtimeMs < RETRY_STALE_MS) return false
      await unlink(path)
      return await reserveSlot(path, now)
    } catch {
      return false
    }
  }
}

async function claimCardFromChrome(directory) {
  const cookieHeader = await getUstcCookieHeader({ directory })
  return claimUstcCampusCard({ cookieHeader })
}

export async function pluginCheckinEnabled(directory) {
  try {
    const settings = JSON.parse(
      readFileSync(join(directory, "settings.json"), "utf8"),
    )
    if (
      settings.pluginCheckins &&
      Object.prototype.hasOwnProperty.call(settings.pluginCheckins, "qoder-cn")
    ) {
      return settings.pluginCheckins["qoder-cn"] === true
    }
    return settings.qoderCheckin === true
  } catch {
    return false
  }
}

export async function runDueCardAttempts({
  directory,
  now = new Date(),
  claimCard,
  log = (...args) => console.log(...args),
}) {
  const { date } = beijingClock(now)
  const due = dueCardSlots(now)
  if (!due.length) return []

  await mkdir(join(directory, "ustc-qoder-card"), { recursive: true })
  const done = []
  const claim = claimCard ?? (() => claimCardFromChrome(directory))

  for (const slot of due) {
    const path = cardAttemptPath(directory, date, slot)
    if (!(await reserveSlot(path, now))) continue

    let result
    try {
      result = await claim()
    } catch (error) {
      result = {
        outcome: "failed",
        message: String(error?.message ?? error),
      }
    }

    const record = {
      date,
      slot: slot.id,
      time: slot.label,
      attemptedAt: new Date().toISOString(),
      ...result,
    }
    await writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
    done.push(record)
    log(`USTC Qoder 校园卡 ${slot.label} 尝试：${result.message ?? result.outcome}`)
  }

  return done
}

export function startCardScheduler({
  directory,
  intervalMs = 30_000,
  claimCard,
  log = (...args) => console.log(...args),
}) {
  if (globalThis[TIMER_SYMBOL]) clearInterval(globalThis[TIMER_SYMBOL])

  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      if (!(await pluginCheckinEnabled(directory))) return
      await runDueCardAttempts({
        directory,
        now: new Date(),
        claimCard: claimCard ?? (() => claimCardFromChrome(directory)),
        log,
      })
    } catch (error) {
      console.error(`USTC Qoder 校园卡调度器：${error?.message ?? error}`)
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  // CLI commands start their own short-lived Bun host. Do not keep such a
  // host alive (and do not make a read-only `magpie quota` hang).
  timer.unref?.()
  globalThis[TIMER_SYMBOL] = timer
  return timer
}

export const _internal = { reserveSlot }
