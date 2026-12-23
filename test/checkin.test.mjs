import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { _internal as pluginInternal } from "../index.mjs"
import {
  beijingClock,
  cardAttemptPath,
  CARD_SLOTS,
  dueCardSlots,
  pluginCheckinEnabled,
  runDueCardAttempts,
} from "../lib/card-scheduler.mjs"
import {
  findCheckinForms,
  findTaskForms,
  mapClaimResponse,
  parseUstcDashboard,
  setUstcAutoRenew,
  _internal as ustcInternal,
} from "../lib/ustc-qoder.mjs"

const { buildUstcUsageExtras, combineCheckinOutcomes } = pluginInternal

const DASHBOARD_HTML = `
  <div class='wallet'>
    <div class='w-pair w-pref'><div>
      <div class='w-label'><b>自动续领</b><span class='w-state'>已开启</span></div>
      <small role='status'>剩余 300 时自动申请</small>
    </div>
    <form method='post' action='/qoder/wallet'>
      <input type='hidden' name='csrf' value='WALLET_CSRF'>
      <button type='submit' class='w-switch' role='switch' aria-label='自动续领'
        aria-checked='true' name='action' value='disable'></button>
    </form></div>
    <div class='w-pair'><h2>待发放</h2>
      <button type='button' aria-label='待发放 14,000，查看额度明细'>
        <b class='w-sum'>14,000</b>
      </button>
    </div>
  </div>
  <div class='task' data-cat='daily'><h3>今天刷一次校园卡<span class='amt'>+2,000</span></h3>
    <div class='trow'><span class='tag ok'>今日已完成</span><span class='tag'>限量</span></div></div>
  <div class='task' data-cat='daily'><h3>每日签到<span class='amt'>+2,000</span></h3>
    <div class='trow'><span class='tag ok'>今日已签到</span></div></div>
  <div class='task' data-cat='monthly'><h3>入驻词元工坊<span class='amt'>+2,000</span></h3>
    <div class='trow'><span class='tag'>未完成</span></div></div>
  <div class='task' data-cat='invite'><h3>寻找“原始人”<span class='amt'>+2,000</span></h3>
    <div class='trow'><span class='tag'>已提交 1 人</span></div></div>
`

test("selects only the check-in task, never the first task on the page", () => {
  const html = `
    <form data-task="card"><input name="csrf" value="WRONG"><button>暂不可领</button></form>
    <form onsubmit="claim(event)" data-task="checkin">
      <input type="hidden" name="csrf" value="RIGHT">
      <button type="submit">立即签到</button>
    </form>
    <form data-task="iwan"><input name="csrf" value="ALSO_WRONG"></form>
  `
  expect(findCheckinForms(html)).toEqual([
    { csrf: "RIGHT", disabled: false, buttonText: "立即签到" },
  ])
})

test("recognises the disabled, already-completed check-in button", () => {
  const html = `
    <form onsubmit="claim(event)" data-task="checkin">
      <input type="hidden" name="csrf" value="TOKEN">
      <button disabled type="submit">已签到</button>
    </form>
  `
  expect(findCheckinForms(html)).toEqual([
    { csrf: "TOKEN", disabled: true, buttonText: "已签到" },
  ])
})

test("finds the campus-card task separately from the check-in task", () => {
  const html = `
    <form data-task="card"><input name="csrf" value="CARD"><button>领取奖励</button></form>
    <form data-task="checkin"><input name="csrf" value="CHECKIN"><button disabled>已签到</button></form>
  `
  expect(findTaskForms(html, "card")).toEqual([
    { csrf: "CARD", disabled: false, buttonText: "领取奖励" },
  ])
})

test("maps the new deferred-credit response", () => {
  expect(mapClaimResponse(200, { ok: true, reason: "saved", amount: 2000 })).toEqual({
    outcome: "claimed",
    credit: 2000,
    message: "USTC Qoder：签到成功，2000 额度已进入待发放",
  })
  expect(mapClaimResponse(200, { ok: false, reason: "checked_in_today", amount: 0 })).toEqual({
    outcome: "done",
    message: "USTC Qoder：今日已签到",
  })
  expect(mapClaimResponse(200, { ok: true, reason: "sold_out" }).outcome).toBe("done")
  expect(mapClaimResponse(200, { ok: false, reason: "csrf" }).outcome).toBe("failed")
})

test("maps a campus-card claim without confusing it with not completed", () => {
  expect(ustcInternal.mapCardClaimResponse(200, { ok: true, reason: "saved", amount: 2000 })).toEqual({
    outcome: "claimed",
    credit: 2000,
    message: "USTC Qoder：校园卡奖励领取成功，2000 额度已进入待发放",
  })
  expect(ustcInternal.mapCardClaimResponse(200, { ok: false, reason: "not_done" }).outcome).toBe(
    "not_eligible",
  )
  expect(
    ustcInternal.mapCardClaimResponse(200, { ok: false, reason: "task_already_claimed" }).outcome,
  ).toBe("already_claimed")
})

test("keeps both the USTC and official Qoder outcomes", () => {
  expect(
    combineCheckinOutcomes(
      { outcome: "inactive", message: "Qoder CN：当前没有签到活动" },
      { outcome: "claimed", credit: 2000, message: "USTC Qoder：签到成功，2000 额度已进入待发放" },
    ),
  ).toMatchObject({ outcome: "claimed", credit: 2000 })

  const failed = combineCheckinOutcomes(
    { outcome: "failed", message: "Qoder CN：not yet offered", until: "2026-12-24T02:01:00.000Z" },
    { outcome: "done", message: "USTC Qoder：今日已签到" },
  )
  expect(failed.outcome).toBe("failed")
  expect(failed.message).toContain("USTC Qoder")
  expect(failed.until).toBe("2026-12-24T02:01:00.000Z")
})

test("uses Beijing time for the campus-card slots", () => {
  expect(beijingClock(new Date("2026-12-24T04:29:59Z"))).toEqual({
    date: "2026-12-24",
    minute: 12 * 60 + 29,
  })
  expect(dueCardSlots(new Date("2026-12-24T04:29:59Z"))).toEqual([])
  expect(dueCardSlots(new Date("2026-12-24T04:30:00Z")).map((s) => s.id)).toEqual(["lunch"])
  expect(dueCardSlots(new Date("2026-12-24T09:59:59Z")).map((s) => s.id)).toEqual(["lunch"])
  expect(dueCardSlots(new Date("2026-12-24T10:00:00Z")).map((s) => s.id)).toEqual([
    "lunch",
    "dinner",
  ])
})

test("attempts the campus-card slot once at 12:30 and once at 18:00", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ustc-qoder-card-test-"))
  try {
    let calls = 0
    const claimCard = async () => {
      calls += 1
      return calls === 1
        ? { outcome: "not_eligible", message: "还没有校园卡交易" }
        : { outcome: "claimed", credit: 2000, message: "领取成功" }
    }
    const log = () => {}

    await runDueCardAttempts({ directory, now: new Date("2026-12-24T04:29:59Z"), claimCard, log })
    expect(calls).toBe(0)

    await runDueCardAttempts({ directory, now: new Date("2026-12-24T04:30:00Z"), claimCard, log })
    expect(calls).toBe(1)
    await runDueCardAttempts({ directory, now: new Date("2026-12-24T04:31:00Z"), claimCard, log })
    expect(calls).toBe(1)

    await runDueCardAttempts({ directory, now: new Date("2026-12-24T09:59:59Z"), claimCard, log })
    expect(calls).toBe(1)
    await runDueCardAttempts({ directory, now: new Date("2026-12-24T10:00:00Z"), claimCard, log })
    expect(calls).toBe(2)
    await runDueCardAttempts({ directory, now: new Date("2026-12-24T10:01:00Z"), claimCard, log })
    expect(calls).toBe(2)

    const lunch = JSON.parse(
      await readFile(cardAttemptPath(directory, "2026-12-24", CARD_SLOTS[0]), "utf8"),
    )
    const dinner = JSON.parse(
      await readFile(cardAttemptPath(directory, "2026-12-24", CARD_SLOTS[1]), "utf8"),
    )
    expect(lunch.outcome).toBe("not_eligible")
    expect(dinner).toMatchObject({ outcome: "claimed", credit: 2000, time: "18:00" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a late or restarted host catches up a missed slot only once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ustc-qoder-card-test-"))
  try {
    let calls = 0
    const claimCard = async () => {
      calls += 1
      return { outcome: "not_eligible", message: "还没有校园卡交易" }
    }
    await runDueCardAttempts({
      directory,
      now: new Date("2026-12-24T07:00:00Z"), // 15:00 Beijing, both before dinner
      claimCard,
      log: () => {},
    })
    await runDueCardAttempts({
      directory,
      now: new Date("2026-12-24T07:01:00Z"),
      claimCard,
      log: () => {},
    })
    expect(calls).toBe(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the campus-card timer follows the Qoder CN daily check-in switch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ustc-qoder-card-test-"))
  try {
    await writeFile(
      join(directory, "settings.json"),
      JSON.stringify({ pluginCheckins: { "qoder-cn": true } }),
    )
    expect(await pluginCheckinEnabled(directory)).toBe(true)

    await writeFile(
      join(directory, "settings.json"),
      JSON.stringify({ pluginCheckins: { "qoder-cn": false }, qoderCheckin: true }),
    )
    expect(await pluginCheckinEnabled(directory)).toBe(false)

    await writeFile(join(directory, "settings.json"), JSON.stringify({ qoderCheckin: true }))
    expect(await pluginCheckinEnabled(directory)).toBe(true)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("parses pending credits, unfinished tasks, and the auto-renew switch", () => {
  const dashboard = parseUstcDashboard(DASHBOARD_HTML)
  expect(dashboard.pending).toEqual({ amount: 14000, text: "14,000" })
  expect(dashboard.autoRenew).toMatchObject({
    enabled: true,
    nextAction: "disable",
    csrf: "WALLET_CSRF",
    note: "剩余 300 时自动申请",
  })
  expect(dashboard.incompleteTasks).toEqual(["入驻词元工坊", "寻找“原始人”"])
  expect(dashboard.tasks.map((task) => task.completed)).toEqual([true, true, false, false])
})

test("builds usage-card rows and actions for pending, tasks, and auto-renew", () => {
  const dashboard = parseUstcDashboard(DASHBOARD_HTML)
  const extras = buildUstcUsageExtras(dashboard, { cardActions: true })
  expect(extras.windows.map((window) => window.name)).toEqual([
    "USTC 待发放积分",
    "USTC 未完成任务",
    "USTC 自动续领",
  ])
  expect(extras.windows[0]).toMatchObject({ display: "14,000", aside: true })
  expect(extras.windows[1]).toMatchObject({
    display: "入驻词元工坊、寻找“原始人”",
    aside: true,
  })
  expect(extras.windows[2].display).toContain("已开启")
  expect(extras.actions.map((action) => action.id)).toEqual([
    "ustc-open-page",
    "ustc-auto-renew-off",
  ])
  expect(extras.actions[1].confirm).toContain("不会自动发放")
})

test("turning auto-renew off submits the wallet form with its CSRF and verifies the result", async () => {
  const disabledHtml = DASHBOARD_HTML.replace("aria-checked='true'", "aria-checked='false'").replace(
    "value='disable'",
    "value='enable'",
  )
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return new Response(init.method === "POST" ? disabledHtml : DASHBOARD_HTML, { status: 200 })
  }

  const result = await setUstcAutoRenew({
    cookieHeader: "qseat_sid=test",
    enabled: false,
    fetchImpl,
  })
  expect(result).toMatchObject({ changed: true, enabled: false })
  expect(calls).toHaveLength(2)
  expect(calls[1].url).toContain("/qoder/wallet")
  expect(String(calls[1].init.body)).toBe("csrf=WALLET_CSRF&action=disable")
})

test("setting the auto-renew switch to its current state does not submit", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(DASHBOARD_HTML, { status: 200 })
  }
  const result = await setUstcAutoRenew({
    cookieHeader: "qseat_sid=test",
    enabled: true,
    fetchImpl,
  })
  expect(result).toMatchObject({ changed: false, enabled: true })
  expect(calls).toBe(1)
})
