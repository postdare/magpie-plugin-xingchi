import { expect, test } from "bun:test"
import { XingchiPlugin } from "../index.mjs"

const PANEL = "https://api.xingchiapi.com"

function stubPanel(replies) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", auth: init?.headers?.authorization ?? null, body: init?.body ?? null })
    const next = replies[Math.min(calls.length - 1, replies.length - 1)]
    return new Response(next.body, { status: next.status })
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

const json = (data, extra = {}) => JSON.stringify({ code: 0, ...extra, data })

async function hooks(options = {}) {
  return await XingchiPlugin({ client: {} }, options)
}

const tokenAuth = (extra = {}) => ({
  type: "api",
  key: "sk-test",
  metadata: { accessToken: "panel-token", ...extra },
})

test("只有 API key 的账号不签到，也不发请求", async () => {
  const stub = stubPanel([])
  try {
    const { auth } = await hooks()
    const result = await auth.checkin(async () => ({ type: "api", key: "sk-test" }))
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("网页令牌")
    expect(stub.calls).toHaveLength(0)
  } finally {
    stub.restore()
  }
})

test("checkinEnabled=false 时不发请求", async () => {
  const stub = stubPanel([])
  try {
    const { auth } = await hooks({ checkinEnabled: false })
    const result = await auth.checkin(async () => tokenAuth())
    expect(result.outcome).toBe("inactive")
    expect(stub.calls).toHaveLength(0)
  } finally {
    stub.restore()
  }
})

test("没签过：查状态后领取", async () => {
  const stub = stubPanel([
    { status: 200, body: json({ enabled: true, claimed_today: false, amount: 2.5 }) },
    { status: 200, body: json({ amount: 2.5 }) },
  ])
  try {
    const { auth } = await hooks()
    const result = await auth.checkin(async () => tokenAuth())
    expect(result).toMatchObject({ outcome: "claimed", credit: 2.5 })
    expect(stub.calls).toHaveLength(2)
    expect(stub.calls[0].url).toBe(`${PANEL}/api/v1/user/checkin`)
    expect(stub.calls[0].method).toBe("GET")
    expect(stub.calls[0].auth).toBe("Bearer panel-token")
    expect(stub.calls[1].method).toBe("POST")
  } finally {
    stub.restore()
  }
})

test("今天已签：不发领取请求", async () => {
  const stub = stubPanel([{ status: 200, body: json({ enabled: true, claimed_today: true, total_count: 7, streak: 3 }) }])
  try {
    const { auth } = await hooks()
    const result = await auth.checkin(async () => tokenAuth())
    expect(result).toMatchObject({ outcome: "done", streak: 3 })
    expect(result.message).toContain("累计 7 次")
    expect(stub.calls).toHaveLength(1)
  } finally {
    stub.restore()
  }
})

test("站点没开签到活动", async () => {
  const stub = stubPanel([{ status: 200, body: json({ enabled: false }) }])
  try {
    const { auth } = await hooks()
    expect(await auth.checkin(async () => tokenAuth())).toMatchObject({ outcome: "inactive" })
    expect(stub.calls).toHaveLength(1)
  } finally {
    stub.restore()
  }
})

test("重复领取按已签处理", async () => {
  const stub = stubPanel([
    { status: 200, body: json({ enabled: true, claimed_today: false }) },
    { status: 400, body: JSON.stringify({ code: "CHECKIN_ALREADY_CLAIMED", reason: "CHECKIN_ALREADY_CLAIMED", message: "已签" }) },
  ])
  try {
    const { auth } = await hooks()
    expect(await auth.checkin(async () => tokenAuth())).toMatchObject({ outcome: "done" })
  } finally {
    stub.restore()
  }
})

test("401 时用 refresh_token 续期后重试，并把新令牌写回账号", async () => {
  const stub = stubPanel([
    { status: 401, body: JSON.stringify({ code: "INVALID_TOKEN", message: "Invalid token" }) },
    { status: 200, body: json({ access_token: "fresh-token", refresh_token: "fresh-refresh" }) },
    { status: 200, body: json({ enabled: true, claimed_today: true }) },
  ])
  const written = []
  const input = { client: { auth: { set: async (payload) => written.push(payload) } } }
  try {
    const plugin = await XingchiPlugin(input, {})
    const result = await plugin.auth.checkin(async () => tokenAuth({ refreshToken: "old-refresh" }))
    expect(result.outcome).toBe("done")
    expect(stub.calls.map((call) => call.url)).toEqual([
      `${PANEL}/api/v1/user/checkin`,
      `${PANEL}/api/v1/auth/refresh`,
      `${PANEL}/api/v1/user/checkin`,
    ])
    expect(stub.calls[1].body).toBe(JSON.stringify({ refresh_token: "old-refresh" }))
    expect(stub.calls[2].auth).toBe("Bearer fresh-token")
    expect(written).toHaveLength(1)
    expect(written[0].body.metadata).toMatchObject({ accessToken: "fresh-token", panelToken: "fresh-token", refreshToken: "fresh-refresh" })
    // 网关 key 不能被面板令牌顶掉。
    expect(written[0].body.key).toBe("sk-test")
  } finally {
    stub.restore()
  }
})

test("401 且没有 refresh_token：失败并提示重新登录", async () => {
  const stub = stubPanel([{ status: 401, body: JSON.stringify({ code: "INVALID_TOKEN", message: "Invalid token" }) }])
  try {
    const { auth } = await hooks()
    const result = await auth.checkin(async () => tokenAuth())
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("重新登录")
    expect(stub.calls).toHaveLength(1)
  } finally {
    stub.restore()
  }
})

test("网页令牌登录：校验令牌，缺 API key 直接失败", async () => {
  const stub = stubPanel([{ status: 200, body: json({ email: "a@b.c" }) }])
  try {
    const { auth } = await hooks()
    const method = auth.methods.find((m) => m.label.includes("网页令牌"))
    expect(method.prompts.map((p) => p.key)).toEqual(["accessToken", "refreshToken", "apiKey"])

    expect(await method.authorize({ accessToken: "t" })).toMatchObject({ type: "failed" })
    const ok = await method.authorize({ accessToken: "t", refreshToken: "r", apiKey: "sk-1" })
    expect(ok).toMatchObject({ type: "success", key: "sk-1", accountId: "a@b.c" })
    expect(ok.metadata).toMatchObject({ accessToken: "t", panelToken: "t", refreshToken: "r" })
    expect(stub.calls[0].url).toBe(`${PANEL}/api/v1/auth/me`)
  } finally {
    stub.restore()
  }
})

test("网页令牌登录：令牌无效时失败", async () => {
  const stub = stubPanel([{ status: 401, body: JSON.stringify({ code: "INVALID_TOKEN", message: "Invalid token" }) }])
  try {
    const { auth } = await hooks()
    const method = auth.methods.find((m) => m.label.includes("网页令牌"))
    const result = await method.authorize({ accessToken: "bad", apiKey: "sk-1" })
    expect(result).toMatchObject({ type: "failed" })
    expect(result.error).toContain("网页令牌无效")
  } finally {
    stub.restore()
  }
})
