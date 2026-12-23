import { startCardScheduler } from "./lib/card-scheduler.mjs"
import { launchChromeForUstcLogin } from "./lib/chrome-cdp.mjs"
import { getUstcCookieHeader } from "./lib/ustc-session.mjs"
import {
  checkInUstcQoder,
  fetchUstcDashboard,
  setUstcAutoRenew,
  USTC_QODER_URL,
} from "./lib/ustc-qoder.mjs"

const PROVIDER = "qoder-cn"
const UPSTREAM = "@magpie-community/opencode-qoder-auth"

async function loadUpstreamPlugin() {
  let entry
  try {
    entry = import.meta.resolve(UPSTREAM)
  } catch (error) {
    throw new Error(`需要先安装 ${UPSTREAM}：${error?.message ?? error}`)
  }

  // The package's "." export is its OpenCode 2.x facade, which does not
  // expose the v1 plugin functions. Load the v1 facade shipped beside it
  // (and keep the entry itself as a fallback if the package reshapes).
  const entryURL = new URL(entry)
  const candidates = [
    new URL("./opencode.mjs", entryURL).href,
    entryURL.href,
    new URL("./index.mjs", entryURL).href,
  ]
  for (const candidate of candidates) {
    try {
      const upstream = await import(candidate)
      if (typeof upstream.QoderCNAuthPlugin === "function") return upstream
    } catch {
      // Try the next entry; the error below names the incompatible package.
    }
  }
  throw new Error(`${UPSTREAM} 没有可用的 v1 导出 QoderCNAuthPlugin，可能是不兼容的新版本`)
}

function outcomeMessage(outcome) {
  switch (outcome) {
    case "claimed":
      return "签到成功"
    case "done":
      return "今日已签到"
    case "inactive":
      return "当前没有签到活动"
    case "ineligible":
      return "当前账号不能参与"
    case "captcha":
      return "需要在网页完成验证"
    case "action_required":
      return "需要在网页完成操作"
    default:
      return "签到失败"
  }
}

function resultMessage(result) {
  return result?.message ? String(result.message) : outcomeMessage(result?.outcome)
}

/**
 * Turn the USTC task page into extra usage-card rows and actions. The rows
 * are aside-only so they never affect Magpie's routing or account ordering.
 */
function buildUstcUsageExtras(dashboard, { cardActions = false, error = null } = {}) {
  const windows = []
  const actions = []

  if (!dashboard) {
    windows.push({
      name: "USTC 状态",
      display: `读取失败：${error ?? "未知错误"}`,
      aside: true,
    })
  } else {
    windows.push({
      name: "USTC 待发放积分",
      display: dashboard.pending.text ?? "未读取到",
      aside: true,
    })

    const names = dashboard.incompleteTasks ?? []
    windows.push({
      name: "USTC 未完成任务",
      display: names.length ? names.join("、") : "无",
      aside: true,
    })

    const renew = dashboard.autoRenew
    windows.push({
      name: "USTC 自动续领",
      display:
        renew.enabled === true
          ? `已开启${renew.note ? ` · ${renew.note}` : ""}`
          : renew.enabled === false
            ? "已关闭"
            : "状态未知",
      aside: true,
    })
  }

  if (cardActions) {
    actions.push({ id: "ustc-open-page", label: "打开 USTC 任务页" })
    if (dashboard?.autoRenew?.enabled === true) {
      actions.push({
        id: "ustc-auto-renew-off",
        label: "关闭自动续领",
        confirm: "关闭后，签到所得的待发放额度不会自动发放；需要时可到 USTC 页面重新开启。",
      })
    } else if (dashboard?.autoRenew?.enabled === false) {
      actions.push({ id: "ustc-auto-renew-on", label: "开启自动续领" })
    }
  }

  return { windows, actions }
}

/**
 * Combine two independent daily check-ins for the same Qoder CN account:
 * Qoder's own campaign (kept from the upstream plugin) and USTC's shared
 * quota check-in. A failure in either one stays a failure so Magpie retries
 * later; a success in either one is never hidden.
 */
function combineCheckinOutcomes(qoder, ustc) {
  const both = [ustc, qoder]
  const message = [...new Set(both.map(resultMessage).filter(Boolean))].join("；").slice(0, 300)
  const qoderExtras = {
    ...(qoder?.signIn ? { signIn: qoder.signIn } : {}),
    ...(qoder?.until ? { until: qoder.until } : {}),
  }

  const failure = both.find((result) => result?.outcome === "failed")
  if (failure) {
    return { outcome: "failed", message, ...qoderExtras }
  }

  const special = qoder?.outcome === "captcha" || qoder?.outcome === "action_required" ? qoder : null
  if (special) {
    return { ...special, message, ...qoderExtras }
  }

  const claimed = both.filter((result) => result?.outcome === "claimed")
  if (claimed.length) {
    const credit = claimed.reduce((sum, result) => sum + (Number(result.credit) || 0), 0)
    return {
      outcome: "claimed",
      ...(credit ? { credit } : {}),
      ...(qoder?.streak ? { streak: qoder.streak } : {}),
      message,
      ...qoderExtras,
    }
  }

  const done = both.filter((result) => result?.outcome === "done")
  if (done.length) {
    const credit = done.reduce((sum, result) => sum + (Number(result.credit) || 0), 0)
    return {
      outcome: "done",
      ...(credit ? { credit } : {}),
      ...(qoder?.streak ? { streak: qoder.streak } : {}),
      message,
      ...qoderExtras,
    }
  }

  // USTC always answers claimed/done/failed. When its answer is not the
  // deciding one, the upstream Qoder answer (inactive/ineligible) is kept.
  return {
    outcome: qoder?.outcome ?? "failed",
    message,
    ...qoderExtras,
  }
}

async function safeCheckin(fn) {
  try {
    return await fn()
  } catch (error) {
    return {
      outcome: "failed",
      message: String(error?.message ?? error),
      ...(error?.signIn ? { signIn: error.signIn } : {}),
    }
  }
}

export const UstcQoderCheckinPlugin = async (input) => {
  const upstream = await loadUpstreamPlugin()
  const base = await upstream.QoderCNAuthPlugin(input)
  const originalAuth = base?.auth
  const qoderCheckin = originalAuth?.checkin
  const originalUsage = originalAuth?.usage
  const originalAction = originalAuth?.action
  const cardActions = input.magpie?.cardActions === true
  const getCookieHeader = () => getUstcCookieHeader({ directory: input.directory })

  if (originalAuth?.provider !== PROVIDER || typeof qoderCheckin !== "function") {
    throw new Error(
      `上游插件没有提供 ${PROVIDER} 的 auth.checkin；请检查 ${UPSTREAM} 版本`,
    )
  }

  // auth.checkin runs once per Magpie check-in pass. The campus-card task
  // has its own 12:30 and 18:00 windows, so it uses a small in-process timer
  // plus a per-slot file that makes each window run at most once.
  startCardScheduler({ directory: input.directory })

  return {
    ...base,
    auth: {
      ...originalAuth,
      async usage(getAuth, provider) {
        const original = typeof originalUsage === "function" ? await originalUsage(getAuth, provider) : {}
        let dashboard = null
        let error = null
        try {
          dashboard = await fetchUstcDashboard({ cookieHeader: await getCookieHeader() })
        } catch (caught) {
          error = String(caught?.message ?? caught)
        }

        const extras = buildUstcUsageExtras(dashboard, { cardActions, error })
        const actions = [...extras.actions, ...(Array.isArray(original?.actions) ? original.actions : [])].slice(0, 4)
        return {
          ...original,
          windows: [...(original?.windows ?? []), ...extras.windows],
          ...(actions.length ? { actions } : {}),
        }
      },
      async action(getAuth, provider, request) {
        if (request?.id === "ustc-open-page") {
          if (process.platform === "win32") {
            await launchChromeForUstcLogin({
              directory: input.directory,
              url: USTC_QODER_URL,
            })
            return {
              message:
                "已打开专用 Chrome 登录窗口。请在该窗口登录 USTC，然后刷新用量页；使用期间请保持窗口打开。",
            }
          }
          return { url: USTC_QODER_URL }
        }
        if (request?.id === "ustc-auto-renew-off") {
          const result = await setUstcAutoRenew({
            cookieHeader: await getCookieHeader(),
            enabled: false,
          })
          return { message: result.message }
        }
        if (request?.id === "ustc-auto-renew-on") {
          const result = await setUstcAutoRenew({
            cookieHeader: await getCookieHeader(),
            enabled: true,
          })
          return { message: result.message }
        }
        if (typeof originalAction === "function") return originalAction(getAuth, provider, request)
        throw new Error(`未知的 Qoder CN 操作：${request?.id ?? "(none)"}`)
      },
      async checkin(getAuth, provider) {
        const qoder = await safeCheckin(() => qoderCheckin(getAuth, provider))

        let ustc
        try {
          ustc = await checkInUstcQoder({ cookieHeader: await getCookieHeader() })
        } catch (error) {
          ustc = {
            outcome: "failed",
            message: String(error?.message ?? error),
          }
        }

        return combineCheckinOutcomes(qoder, ustc)
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  UPSTREAM,
  buildUstcUsageExtras,
  combineCheckinOutcomes,
}
