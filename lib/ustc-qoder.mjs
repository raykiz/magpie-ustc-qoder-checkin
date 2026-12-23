export const USTC_QODER_URL = "https://tokenworks.ustc.edu.cn/qoder/"
export const USTC_CLAIM_URL = "https://tokenworks.ustc.edu.cn/qoder/api/claim"
export const USTC_WALLET_URL = "https://tokenworks.ustc.edu.cn/qoder/wallet"
export const USTC_CHECKIN_TASK = "checkin"
export const USTC_CARD_TASK = "card"

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

const REASON_TEXT = {
  not_done: "暂无完成记录，请稍后刷新",
  unavailable: "核验服务暂不可用",
  task_already_claimed: "任务已领取",
  checked_in_today: "今日已签到",
  slots_gone: "今日名额已用完",
  qoder_error: "发放失败，额度未变动",
  qoder_unavailable: "额度服务暂不可用",
  wallet_paused: "额度发放已暂停",
  grant_pending: "上一笔到账确认中，请稍后再领",
  duplicate: "请刷新查看最新额度",
  person_cap: "本周期个人额度已达上限",
  pool_frozen: "共享池暂停发放",
  daily_limit: "今日额度已发完",
  no_cycle: "暂未开放领取",
  budget_spent: "本批额度已发完",
  csrf: "页面已过期，请刷新后重试",
}

function attr(openingTag, name) {
  const re = new RegExp(
    String.raw`\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`,
    "i",
  )
  const match = re.exec(openingTag)
  if (!match) return null
  return (match[1] ?? match[2] ?? match[3] ?? "").replaceAll("&amp;", "&")
}

/**
 * Return the forms for one task. The page has several data-task forms
 * (card, checkin, iwan, nfc, invites); never assume the first one is ours.
 */
export function findTaskForms(pageHtml, taskId) {
  const forms = []
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi
  for (const match of pageHtml.matchAll(formRe)) {
    const attrs = match[1]
    const body = match[2]
    if (attr(attrs, "data-task") !== taskId) continue

    let csrf = null
    for (const input of body.matchAll(/<input\b[^>]*>/gi)) {
      if (attr(input[0], "name") === "csrf") {
        csrf = attr(input[0], "value")
        break
      }
    }

    const button = /<button\b[^>]*>([\s\S]*?)<\/button>/i.exec(body)
    const opening = button ? button[0].split(">", 1)[0] : ""
    forms.push({
      csrf,
      disabled: /\bdisabled\b/i.test(opening),
      buttonText: button ? button[1].replace(/<[^>]+>/g, "").trim() : "",
    })
  }
  return forms
}

export function findCheckinForms(pageHtml) {
  return findTaskForms(pageHtml, USTC_CHECKIN_TASK)
}

export function mapClaimResponse(status, data) {
  if (status !== 200) {
    const reason = data && typeof data.reason === "string" ? `（${data.reason}）` : ""
    return { outcome: "failed", message: `USTC Qoder 签到接口 HTTP ${status}${reason}` }
  }
  if (!data || typeof data !== "object") {
    return { outcome: "failed", message: "USTC Qoder 签到接口返回了无法识别的内容" }
  }

  const reason = typeof data.reason === "string" ? data.reason : ""
  const amount = Number(data.amount)
  const credit = Number.isFinite(amount) && amount > 0 ? amount : undefined

  if (data.ok === true) {
    if (reason === "sold_out") {
      return { outcome: "done", message: "USTC Qoder：今日已签到，但今日名额已用完" }
    }
    if (reason === "saved") {
      return {
        outcome: "claimed",
        ...(credit ? { credit } : {}),
        message: `USTC Qoder：签到成功，${credit ?? "签到"} 额度已进入待发放`,
      }
    }
    return {
      outcome: "claimed",
      ...(credit ? { credit } : {}),
      message: credit ? `USTC Qoder：签到成功，发放 ${credit} 额度` : "USTC Qoder：今日签到成功",
    }
  }

  if (reason === "checked_in_today" || reason === "task_already_claimed") {
    return { outcome: "done", message: "USTC Qoder：今日已签到" }
  }
  if (reason === "sold_out") {
    return { outcome: "done", message: "USTC Qoder：今日已签到，但今日名额已用完" }
  }

  return {
    outcome: "failed",
    message: `USTC Qoder 签到失败：${REASON_TEXT[reason] ?? (reason || "接口没有返回结果")}`,
  }
}

function pageLooksSignedOut(pageHtml) {
  return (
    /\/qoder\/auth\/login/.test(pageHtml) ||
    /<title>[^<]*(?:登录|login)[^<]*<\/title>/i.test(pageHtml) ||
    /统一身份认证登录/.test(pageHtml)
  )
}

async function fetchTaskPage(cookieHeader, fetchImpl) {
  const pageResponse = await fetchImpl(USTC_QODER_URL, {
    headers: {
      accept: "text/html,application/xhtml+xml",
      cookie: cookieHeader,
      "user-agent": USER_AGENT,
    },
  })
  const pageHtml = await pageResponse.text()
  if (!pageResponse.ok) {
    throw new Error(`USTC Qoder 页面返回 HTTP ${pageResponse.status}`)
  }
  return pageHtml
}

async function postClaim(cookieHeader, taskId, csrf, fetchImpl) {
  const body = new URLSearchParams()
  body.set("task_id", taskId)
  body.set("csrf", csrf)

  const response = await fetchImpl(USTC_CLAIM_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      cookie: cookieHeader,
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://tokenworks.ustc.edu.cn",
      referer: USTC_QODER_URL,
      "user-agent": USER_AGENT,
    },
    body,
  })

  const responseText = await response.text()
  try {
    return { status: response.status, data: JSON.parse(responseText) }
  } catch {
    if (pageLooksSignedOut(responseText)) {
      throw new Error("USTC Qoder 登录已过期，请重新登录签到页")
    }
    throw new Error(`USTC Qoder 签到接口没有返回 JSON（HTTP ${response.status}）`)
  }
}

/**
 * Check in with a tokenworks.ustc.edu.cn cookie string.
 * Returns the same outcome shape as a Magpie auth.checkin hook.
 */
export async function checkInUstcQoder({
  cookieHeader,
  fetchImpl = fetch,
  verbose = false,
}) {
  if (!cookieHeader) throw new Error("缺少 USTC Qoder 登录 Cookie")

  const pageHtml = await fetchTaskPage(cookieHeader, fetchImpl)
  const forms = findCheckinForms(pageHtml)
  if (!forms.length) {
    if (pageLooksSignedOut(pageHtml)) {
      throw new Error("Chrome 中的 USTC Qoder 登录已过期，请重新登录签到页")
    }
    throw new Error("USTC Qoder 页面中没有找到 data-task=checkin 的每日签到表单")
  }

  const enabled = forms.find((form) => !form.disabled && form.csrf)
  if (!enabled) {
    if (forms.some((form) => form.disabled)) {
      return { outcome: "done", message: "USTC Qoder：今日已签到（页面已锁定）" }
    }
    throw new Error("USTC Qoder 签到表单缺少 CSRF token")
  }

  if (verbose) console.error("USTC Qoder: submitting daily check-in task")
  const { status, data } = await postClaim(cookieHeader, USTC_CHECKIN_TASK, enabled.csrf, fetchImpl)
  return mapClaimResponse(status, data)
}

function mapCardClaimResponse(status, data) {
  if (status !== 200) {
    const reason = data && typeof data.reason === "string" ? `（${data.reason}）` : ""
    return { outcome: "failed", message: `USTC Qoder 校园卡接口 HTTP ${status}${reason}` }
  }
  if (!data || typeof data !== "object") {
    return { outcome: "failed", message: "USTC Qoder 校园卡接口返回了无法识别的内容" }
  }

  const reason = typeof data.reason === "string" ? data.reason : ""
  const amount = Number(data.amount)
  const credit = Number.isFinite(amount) && amount > 0 ? amount : undefined

  if (data.ok === true) {
    if (reason === "sold_out") {
      return { outcome: "sold_out", message: "USTC Qoder：校园卡奖励今日名额已用完" }
    }
    return {
      outcome: "claimed",
      ...(credit ? { credit } : {}),
      message: credit
        ? `USTC Qoder：校园卡奖励领取成功，${credit} 额度已进入待发放`
        : "USTC Qoder：校园卡奖励领取成功",
    }
  }

  if (reason === "task_already_claimed") {
    return { outcome: "already_claimed", message: "USTC Qoder：校园卡奖励已经领取" }
  }
  if (reason === "not_done") {
    return { outcome: "not_eligible", message: "USTC Qoder：今日还没有检测到校园卡交易，暂不能领取" }
  }
  if (reason === "slots_gone" || reason === "sold_out") {
    return { outcome: "sold_out", message: "USTC Qoder：校园卡奖励今日名额已用完" }
  }
  return {
    outcome: "failed",
    message: `USTC Qoder 校园卡领取失败：${REASON_TEXT[reason] ?? (reason || "接口没有返回结果")}`,
  }
}

/**
 * Claim today's "今天刷一次校园卡" reward when the campus-card transaction
 * has appeared on the task page. This is called by the local card scheduler,
 * not by Magpie's auth.checkin hook.
 */
export async function claimUstcCampusCard({
  cookieHeader,
  fetchImpl = fetch,
  verbose = false,
}) {
  if (!cookieHeader) throw new Error("缺少 USTC Qoder 登录 Cookie")

  const pageHtml = await fetchTaskPage(cookieHeader, fetchImpl)
  const forms = findTaskForms(pageHtml, USTC_CARD_TASK)
  if (!forms.length) {
    if (pageLooksSignedOut(pageHtml)) {
      throw new Error("Chrome 中的 USTC Qoder 登录已过期，请重新登录签到页")
    }
    throw new Error("USTC Qoder 页面中没有找到 data-task=card 的校园卡任务表单")
  }

  const enabled = forms.find((form) => !form.disabled && form.csrf)
  if (!enabled) {
    if (forms.some((form) => /已领/.test(form.buttonText))) {
      return { outcome: "already_claimed", message: "USTC Qoder：校园卡奖励已经领取" }
    }
    return {
      outcome: "not_eligible",
      message: "USTC Qoder：今日还没有检测到校园卡交易，暂不能领取",
    }
  }

  if (verbose) console.error("USTC Qoder: submitting campus-card claim task")
  const { status, data } = await postClaim(cookieHeader, USTC_CARD_TASK, enabled.csrf, fetchImpl)
  return mapCardClaimResponse(status, data)
}

function textOf(fragment) {
  return fragment
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
}

function parsePendingCredits(pageHtml) {
  let text = null
  const labelled = /aria-label=['"]待发放\s+([\d,]+)/i.exec(pageHtml)
  if (labelled) text = labelled[1]

  if (text === null) {
    const heading = /<h2[^>]*>\s*待发放\s*<\/h2>/i.exec(pageHtml)
    if (heading) {
      const nearby = pageHtml.slice(heading.index, heading.index + 800)
      const sum = /<b\b[^>]*class=['"][^'"]*\bw-sum\b[^'"]*['"][^>]*>([\s\S]*?)<\/b>/i.exec(nearby)
      if (sum) text = textOf(sum[1])
    }
  }

  if (text === null) return { amount: null, text: null }
  const normalised = text.replace(/[^\d,.-]/g, "")
  const amount = Number(normalised.replaceAll(",", ""))
  return { amount: Number.isFinite(amount) ? amount : null, text }
}

function parseAutoRenew(pageHtml) {
  const form = /<form\b[^>]*action=['"]\/qoder\/wallet['"][^>]*>([\s\S]*?)<\/form>/i.exec(pageHtml)
  if (!form) return { enabled: null, nextAction: null, csrf: null, note: null }

  const input = /<input\b[^>]*name=['"]csrf['"][^>]*>/i.exec(form[1])
  const button = /<button\b[^>]*role=['"]switch['"][^>]*>/i.exec(form[1])
  let enabled = null
  let nextAction = null
  if (button) {
    const checked = attr(button[0], "aria-checked")
    if (checked === "true") enabled = true
    else if (checked === "false") enabled = false
    nextAction = attr(button[0], "value")
  }

  if (enabled === null) {
    const state = /<span\b[^>]*class=['"][^'"]*\bw-state\b[^'"]*['"][^>]*>([\s\S]*?)<\/span>/i.exec(pageHtml)
    const label = state ? textOf(state[1]) : ""
    if (label.includes("已开启")) enabled = true
    else if (label.includes("已关闭")) enabled = false
  }

  const noteMatch = /<small\b[^>]*role=['"]status['"][^>]*>([\s\S]*?)<\/small>/i.exec(pageHtml)
  return {
    enabled,
    nextAction,
    csrf: input ? attr(input[0], "value") : null,
    note: noteMatch ? textOf(noteMatch[1]) : null,
  }
}

function parseTasks(pageHtml) {
  const tasks = []
  const starts = [...pageHtml.matchAll(/<div\b[^>]*class=['"][^'"]*\btask\b[^'"]*['"][^>]*>/gi)]

  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const block = pageHtml.slice(start.index, starts[index + 1]?.index ?? pageHtml.length)
    const h3 = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block)
    if (!h3) continue

    const title = h3[1].replace(
      /<span\b[^>]*class=['"][^'"]*\bamt\b[^'"]*['"][^>]*>[\s\S]*?<\/span>/gi,
      "",
    )
    const trow = /<div\b[^>]*class=['"][^'"]*\btrow\b[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const tags = [
      ...((trow ? trow[1] : block).matchAll(
        /<span\b[^>]*class=['"]([^'"]*\btag\b[^'"]*)['"][^>]*>([\s\S]*?)<\/span>/gi,
      ) ?? []),
    ]
    const first = tags[0]
    tasks.push({
      name: textOf(title),
      category: attr(start[0], "data-cat") ?? null,
      completed: tags.some((tag) => /\bok\b/.test(tag[1])),
      status: first ? textOf(first[2]) : "",
    })
  }

  return tasks
}

export function parseUstcDashboard(pageHtml) {
  const tasks = parseTasks(pageHtml)
  return {
    pending: parsePendingCredits(pageHtml),
    autoRenew: parseAutoRenew(pageHtml),
    tasks,
    incompleteTasks: tasks.filter((task) => !task.completed).map((task) => task.name),
  }
}

export async function fetchUstcDashboard({ cookieHeader, fetchImpl = fetch }) {
  if (!cookieHeader) throw new Error("缺少 USTC Qoder 登录 Cookie")
  return parseUstcDashboard(await fetchTaskPage(cookieHeader, fetchImpl))
}

export async function setUstcAutoRenew({
  cookieHeader,
  enabled,
  fetchImpl = fetch,
  verbose = false,
}) {
  if (!cookieHeader) throw new Error("缺少 USTC Qoder 登录 Cookie")
  if (typeof enabled !== "boolean") throw new Error("enabled must be true or false")

  const pageHtml = await fetchTaskPage(cookieHeader, fetchImpl)
  const current = parseAutoRenew(pageHtml)
  if (current.enabled === null || !current.csrf) {
    throw new Error("USTC Qoder 页面没有可用的自动续领开关")
  }
  if (current.enabled === enabled) {
    return {
      changed: false,
      enabled,
      message: enabled ? "USTC Qoder：自动续领已经是开启状态" : "USTC Qoder：自动续领已经是关闭状态",
    }
  }

  const body = new URLSearchParams()
  body.set("csrf", current.csrf)
  body.set("action", enabled ? "enable" : "disable")
  if (verbose) console.error(`USTC Qoder: setting auto-renew ${enabled ? "on" : "off"}`)

  const response = await fetchImpl(USTC_WALLET_URL, {
    method: "POST",
    headers: {
      accept: "text/html,application/xhtml+xml",
      cookie: cookieHeader,
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://tokenworks.ustc.edu.cn",
      referer: USTC_QODER_URL,
      "user-agent": USER_AGENT,
    },
    body,
  })
  if (!response.ok) throw new Error(`USTC Qoder 自动续领接口 HTTP ${response.status}`)

  // The form is a normal browser POST that redirects back to the page.
  // Check the state from its final page, falling back to one more read if
  // the response itself does not include the switch.
  let after = parseAutoRenew(await response.text())
  if (after.enabled !== enabled) after = parseAutoRenew(await fetchTaskPage(cookieHeader, fetchImpl))
  if (after.enabled !== enabled) throw new Error("USTC Qoder 自动续领状态没有切换成功")

  return {
    changed: true,
    enabled,
    message: enabled ? "USTC Qoder：自动续领已开启" : "USTC Qoder：自动续领已关闭",
  }
}

export const _internal = { REASON_TEXT, attr, mapCardClaimResponse, textOf }
