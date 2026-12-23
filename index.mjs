import { startCardScheduler } from "./lib/card-scheduler.mjs"
import { readChromeCookies } from "./lib/chrome-cookies.mjs"
import { checkInUstcQoder } from "./lib/ustc-qoder.mjs"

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
 * Combine two independent daily check-ins for the same Qoder CN account:
 * Qoder's own campaign (kept from the upstream plugin) and USTC's shared
 * quota check-in. A failure in either one stays a failure so Magpie retries
 * later; a success in either one is never hidden.
 */
export function combineCheckinOutcomes(qoder, ustc) {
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
      async checkin(getAuth, provider) {
        const qoder = await safeCheckin(() => qoderCheckin(getAuth, provider))

        let ustc
        try {
          const { cookies } = readChromeCookies()
          const cookieHeader = Object.entries(cookies)
            .map(([name, value]) => `${name}=${value}`)
            .join("; ")
          ustc = await checkInUstcQoder({ cookieHeader })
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
  combineCheckinOutcomes,
}
