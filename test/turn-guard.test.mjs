import { expect, test } from "bun:test"
import { XingchiPlugin, _internal } from "../index.mjs"

const { prepareRequestBody, resolveTurnGuard, TURN_GUARD_DEFAULTS, conversationKey, markEscalated, resetEscalations } = _internal

// 一个模型回合在 Responses 回放里的形态：reasoning + assistant 文本 + 工具调用，
// 后面跟工具输出与用户补充指令。
function responsesBody(turns) {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "初始任务" }] }]
  for (let i = 1; i <= turns; i++) {
    input.push({ type: "reasoning", summary: [{ type: "summary_text", text: `思考 ${i}` }] })
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `结论 ${i}` }] })
    input.push({
      type: "function_call",
      call_id: `call_${i}`,
      name: "bash",
      arguments: JSON.stringify({ command: `echo ${i}`, path: `src/file${i}.ts` }),
    })
    input.push({
      type: "function_call_output",
      call_id: `call_${i}`,
      output: `Process exited with code 0\nOutput:\nok ${i}`,
    })
    input.push({ type: "message", role: "user", content: [{ type: "input_text", text: `补充指令 ${i}` }] })
  }
  return { model: "gpt-5.6", input, prompt_cache_key: "sess" }
}

function chatBody(turns) {
  const messages = [{ role: "user", content: "初始任务" }]
  for (let i = 1; i <= turns; i++) {
    messages.push({
      role: "assistant",
      content: `结论 ${i}`,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ path: `src/file${i}.ts` }) } }],
    })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: `ok ${i}` })
    messages.push({ role: "user", content: `补充指令 ${i}` })
  }
  return { model: "gpt-5.6", messages }
}

const callIds = (items) => items.filter((it) => it.type === "function_call").map((it) => it.call_id)
const outputIds = (items) => items.filter((it) => it.type === "function_call_output").map((it) => it.call_id)
const digestText = (items) => items[1]?.content?.[0]?.text ?? ""

test("默认参数：85 轮触发、保留最近 30 轮", () => {
  expect(resolveTurnGuard(undefined)).toEqual(TURN_GUARD_DEFAULTS)
  expect(resolveTurnGuard(false).enabled).toBe(false)
  expect(resolveTurnGuard({ maxTurns: 999 }).maxTurns).toBe(98)
  expect(resolveTurnGuard({ maxTurns: 40, keepRecentTurns: 500 }).keepRecentTurns).toBe(35)
  expect(resolveTurnGuard({ mode: "handoff" }).keepRecentTurns).toBe(12)
})

test("没到阈值不折叠（只做协议改写）", () => {
  const body = responsesBody(40)
  const out = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard()))
  expect(out.input).toEqual(body.input)
  expect(out.store).toBe(false)
  expect(out.prompt_cache_key).toBe("sess")
})

test("关闭后即使超限也不折叠", () => {
  const body = responsesBody(120)
  const out = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard(false)))
  expect(out.input).toEqual(body.input)
  expect(out.prompt_cache_key).toBe("sess")
})

test("Responses：超阈值折叠早期轮次，保留最近轮次与初始任务", () => {
  const opts = resolveTurnGuard()
  const out = JSON.parse(prepareRequestBody(JSON.stringify(responsesBody(100)), opts))
  const items = out.input

  expect(items[0].content[0].text).toBe("初始任务")
  expect(digestText(items)).toContain("folded_turns=\"1..55\"")
  // 步长 85-30=55：折叠 1..55，保留 56..100。
  expect(callIds(items)[0]).toBe("call_56")
  expect(callIds(items).at(-1)).toBe("call_100")
  expect(callIds(items)).toHaveLength(45)
  // 用户补充指令一条不丢：折叠段进摘要，紧跟切点的原样留在尾部。
  const digest = digestText(items)
  expect(digest).toContain("补充指令 1")
  expect(digest).toContain("补充指令 54")
  expect(digest).not.toContain("补充指令 55")
  expect(digest).toContain("src/file55.ts")
  expect(items.some((it) => it.type === "message" && it.role === "user" && it.content?.[0]?.text === "补充指令 55")).toBe(true)
  expect(out.prompt_cache_key).toBe("sess-ep1")
})

test("Responses：保留段里不留孤儿工具输出", () => {
  const body = responsesBody(100)
  // call_1 的输出落在保留段里：调用被折叠，输出必须跟着走，否则网关报配对错误。
  const late = body.input.findIndex((it) => it.type === "function_call_output" && it.call_id === "call_1")
  const [output] = body.input.splice(late, 1)
  body.input.push(output)

  const items = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard())).input
  expect(outputIds(items)).not.toContain("call_1")
  const kept = new Set(callIds(items))
  for (const id of outputIds(items)) expect(kept.has(id)).toBe(true)
})

test("认不出的 item 不进摘要也不丢", () => {
  const body = responsesBody(100)
  body.input.splice(3, 0, { type: "item_reference", id: "msg_1" })
  const items = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard())).input
  expect(items.some((it) => it.type === "item_reference" && it.id === "msg_1")).toBe(true)
  expect(digestText(items)).not.toContain("item_reference")
})

test("折叠是请求体的纯函数：同一段内前缀不变", () => {
  const opts = resolveTurnGuard()
  const a = prepareRequestBody(JSON.stringify(responsesBody(100)), opts)
  const b = prepareRequestBody(JSON.stringify(responsesBody(101)), opts)
  expect(a).toBe(prepareRequestBody(JSON.stringify(responsesBody(100)), opts))
  // 同一 epoch 内，折叠摘要逐字节一致 → 上游 Prompt Cache 命中。
  expect(JSON.parse(a).input[1]).toEqual(JSON.parse(b).input[1])
})

test("紧急折叠：网关已判超限时只保留最近 12 轮", () => {
  const opts = resolveTurnGuard()
  const body = JSON.stringify(responsesBody(40))
  expect(JSON.parse(prepareRequestBody(body, opts)).input).toEqual(responsesBody(40).input)
  const items = JSON.parse(prepareRequestBody(body, opts, true)).input
  expect(callIds(items)).toHaveLength(12)
  expect(callIds(items)[0]).toBe("call_29")
  expect(digestText(items)).toContain("turn-guard-emergency")
})

test("chat/completions：同样按轮折叠", () => {
  const out = JSON.parse(prepareRequestBody(JSON.stringify(chatBody(100)), resolveTurnGuard()))
  const ids = out.messages.filter((m) => m.role === "assistant").flatMap((m) => m.tool_calls.map((c) => c.id))
  expect(ids).toHaveLength(45)
  expect(ids[0]).toBe("call_56")
  expect(out.messages[0]).toEqual({ role: "user", content: "初始任务" })
  expect(out.messages[1].role).toBe("user")
  expect(out.messages[1].content).toContain("补充指令 54")
  expect(out.messages.some((m) => m.role === "user" && m.content === "补充指令 55")).toBe(true)
  const toolIds = out.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)
  expect(toolIds.every((id) => ids.includes(id))).toBe(true)
})

test("log 打开时每条路径都打一行（一行都没有 = 请求没走插件的 loader.fetch）", () => {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  try {
    const on = resolveTurnGuard({ log: true })
    prepareRequestBody(JSON.stringify(responsesBody(40)), on)
    prepareRequestBody(JSON.stringify(responsesBody(100)), on)
    prepareRequestBody("not json", on)
    prepareRequestBody(JSON.stringify({ model: "gpt-5.6", prompt: "hi" }), on)
    prepareRequestBody(JSON.stringify(responsesBody(100)), resolveTurnGuard({ log: true, enabled: false }))
  } finally {
    console.log = original
  }
  expect(lines).toEqual([
    "[xingchi turn-guard] 计数 40 轮（阈值 85），未折叠",
    "[xingchi turn-guard] checkpoint: 100 轮 → 折叠前 55 轮（epoch 1）",
    "[xingchi turn-guard] 请求体不是 JSON，未处理",
    "[xingchi turn-guard] 未识别对话形态，未折叠",
    "[xingchi turn-guard] 已关闭（turnGuard: false），未折叠",
  ])
})

test("非法 JSON 与未触发折叠的 chat 请求体逐字节原样返回", () => {
  const opts = resolveTurnGuard()
  expect(prepareRequestBody("not json", opts)).toBe("not json")
  const chat = JSON.stringify(chatBody(10))
  expect(prepareRequestBody(chat, opts)).toBe(chat)
  const plain = JSON.stringify({ model: "gpt-5.6", prompt: "hi" })
  expect(prepareRequestBody(plain, opts)).toBe(plain)
})

async function loaderFor(options) {
  // 交宿主的记录是模块级状态：每个用例从干净状态开始。
  resetEscalations()
  const hooks = await XingchiPlugin({ client: {} }, options)
  return await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
}

function stubFetch(replies) {
  const original = globalThis.fetch
  const seen = []
  globalThis.fetch = async (_url, init) => {
    const raw = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)
    seen.push(JSON.parse(raw))
    const next = replies[Math.min(seen.length - 1, replies.length - 1)]
    return new Response(next.body, { status: next.status })
  }
  return { seen, restore: () => (globalThis.fetch = original) }
}

test("loader：网关报轮数已满时紧急折叠并重试一次", async () => {
  const stub = stubFetch([
    { status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮，达到上限" } }) },
    { status: 200, body: "ok" },
  ])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    expect(res.status).toBe(200)
    expect(stub.seen).toHaveLength(2)
    expect(stub.seen[0].input.filter((it) => it.type === "function_call")).toHaveLength(40)
    expect(stub.seen[1].input.filter((it) => it.type === "function_call")).toHaveLength(12)
  } finally {
    stub.restore()
  }
})

test("loader：二进制请求体同样折叠并重试", async () => {
  const stub = stubFetch([
    { status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) },
    { status: 200, body: "ok" },
  ])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(responsesBody(40))),
    })
    expect(res.status).toBe(200)
    expect(stub.seen).toHaveLength(2)
    expect(stub.seen[1].input.filter((it) => it.type === "function_call")).toHaveLength(12)
  } finally {
    stub.restore()
  }
})

test("loader：400 与轮数无关时不重试", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "bad tool schema" } }) }])
  try {
    const loader = await loaderFor({})
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    expect(res.status).toBe(400)
    expect(stub.seen).toHaveLength(1)
  } finally {
    stub.restore()
  }
})

test("loader：网关原文里的轮数不是 100 时同样识别（实测报过 105 轮）", async () => {
  const stub = stubFetch([
    { status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 105 轮，达到上限。" } }) },
    { status: 200, body: "ok" },
  ])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    expect(res.status).toBe(200)
    expect(stub.seen).toHaveLength(2)
  } finally {
    stub.restore()
  }
})

test("无损归档：折叠段原样打包成一条 user 消息，往返后与原始请求体一致", () => {
  const original = responsesBody(100)
  const out = JSON.parse(prepareRequestBody(JSON.stringify(original), resolveTurnGuard({ digest: "lossless" })))
  const items = out.input
  const archive = items[1]

  expect(archive.role).toBe("user")
  expect(archive.content[0].text).toContain("不是摘要")
  const archived = JSON.parse(archive.content[1].text)
  expect(Array.isArray(archived)).toBe(true)
  // 前缀 + 归档 + 尾部 拼回去必须逐项等于原请求体：一条信息都不丢。
  expect([items[0], ...archived, ...items.slice(2)]).toEqual(original.input)
  // 归档段不再是模型输出，轮数只剩保留段。
  expect(callIds(items).length).toBe(45)
  expect(out.prompt_cache_key).toBe("sess-ep1")
})

test("无损归档：附件换成编号、原件附在后面", () => {
  const body = responsesBody(100)
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" }
  body.input[5].content.push(image) // 折叠段里的一条 user 消息

  const archive = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard({ digest: "lossless" }))).input[1]
  expect(archive.content).toHaveLength(4)
  expect(archive.content[2]).toEqual({ type: "input_text", text: "Archived attachment 1:" })
  expect(archive.content[3]).toEqual(image)

  const archived = JSON.parse(archive.content[1].text)
  expect(JSON.stringify(archived)).toContain('"archived_attachment":1')
  expect(JSON.stringify(archived)).not.toContain("base64")
})

test("无损归档：重新打包先展开旧归档，不嵌套", () => {
  const opts = resolveTurnGuard({ digest: "lossless" })
  const folded = prepareRequestBody(JSON.stringify(responsesBody(100)), opts)
  // 紧急路径会对已经折叠过的请求体再折一次。
  const again = JSON.parse(prepareRequestBody(folded, opts, true)).input
  const archived = JSON.parse(again[1].content[1].text)

  expect(JSON.stringify(archived)).not.toContain("归档说明")
  expect(archived.some((it) => it.type === "function_call")).toBe(true)
  expect(callIds(again)).toHaveLength(12)
})

test("无损归档：认不出的 item 只进归档，不重复保留", () => {
  const body = responsesBody(100)
  body.input.splice(3, 0, { type: "item_reference", id: "msg_1" })
  const items = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard({ digest: "lossless" }))).input

  expect(items.some((it) => it.type === "item_reference")).toBe(false)
  expect(items[1].content[1].text).toContain("item_reference")
})

test("无损归档：chat 形态同样往返一致", () => {
  const original = chatBody(100)
  const out = JSON.parse(prepareRequestBody(JSON.stringify(original), resolveTurnGuard({ digest: "lossless" })))
  const archive = out.messages[1]

  expect(archive.role).toBe("user")
  expect(archive.content.startsWith("归档说明")).toBe(true)
  const archived = JSON.parse(archive.content.slice(archive.content.indexOf("\n\n[") + 2))
  expect([out.messages[0], ...archived, ...out.messages.slice(2)]).toEqual(original.messages)
})

test("digest 默认是摘要，lossless 才归档", () => {
  expect(resolveTurnGuard().digest).toBe("summary")
  expect(resolveTurnGuard({ digest: "lossless" }).digest).toBe("lossless")
  expect(resolveTurnGuard({ digest: "nonsense" }).digest).toBe("summary")

  const summary = JSON.parse(prepareRequestBody(JSON.stringify(responsesBody(100)), resolveTurnGuard())).input[1]
  expect(summary.content[0].text).toContain("turn-guard-checkpoint")
})

test("交宿主的记录按 模型 + 轮数 + 首条 user 文本 区分", () => {
  expect(conversationKey(JSON.stringify(responsesBody(40)))).not.toBe(conversationKey(JSON.stringify(responsesBody(41))))
  const other = responsesBody(40)
  other.input[0].content[0].text = "另一个任务"
  expect(conversationKey(JSON.stringify(other))).not.toBe(conversationKey(JSON.stringify(responsesBody(40))))
  expect(conversationKey("not json")).toBe(null)
  expect(conversationKey(JSON.stringify({ model: "gpt-5.6", prompt: "hi" }))).toBe(null)
})

test("同一段历史只交宿主一次：第二次退回紧急折叠", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮，达到上限" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const send = () =>
      loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(responsesBody(40)),
      })

    const first = await send()
    expect(await first.text()).toContain("context_length_exceeded")

    // 宿主没压缩、原样重试：不再交宿主（会空转），折叠后仍超限就交回网关的真实 400。
    const second = await send()
    const text = await second.text()
    expect(text).not.toContain("context_length_exceeded")
    expect(text).toContain("已回复 100 轮")
    expect(stub.seen).toHaveLength(4)
    expect(stub.seen[3].input.filter((it) => it.type === "function_call")).toHaveLength(12)
  } finally {
    stub.restore()
  }
})

test("compact 模式：交过一次宿主后同样退回紧急折叠", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { onLimit: "compact" } })
    const send = () =>
      loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(responsesBody(40)),
      })

    expect(await (await send()).text()).toContain("context_length_exceeded")
    expect(stub.seen).toHaveLength(1)

    const second = await send()
    expect(await second.text()).not.toContain("context_length_exceeded")
    expect(stub.seen).toHaveLength(3)
    expect(stub.seen[2].input.filter((it) => it.type === "function_call")).toHaveLength(12)
  } finally {
    stub.restore()
  }
})

test("宿主真的压缩过（轮数下降）后可以再交宿主", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const send = (turns) =>
      loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(responsesBody(turns)),
      })

    expect(await (await send(40)).text()).toContain("context_length_exceeded")
    expect(await (await send(20)).text()).toContain("context_length_exceeded")
  } finally {
    stub.restore()
  }
})

test("交宿主的记录有 TTL：过期后可以再交", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  const originalNow = Date.now
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const send = () =>
      loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(responsesBody(40)),
      })

    expect(await (await send()).text()).toContain("context_length_exceeded")
    expect(await (await send()).text()).not.toContain("context_length_exceeded")

    const base = originalNow()
    Date.now = () => base + 31 * 60 * 1000
    expect(await (await send()).text()).toContain("context_length_exceeded")
  } finally {
    Date.now = originalNow
    stub.restore()
  }
})

test("交宿主的记录有容量上限：被淘汰后可以再交", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const send = () =>
      loader.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(responsesBody(40)),
      })

    expect(await (await send()).text()).toContain("context_length_exceeded")
    expect(await (await send()).text()).not.toContain("context_length_exceeded")

    // 塞满 500 条别的会话记录，最早的那条（本会话）被淘汰。
    for (let i = 0; i < 500; i++) {
      const body = {
        model: "gpt-5.6",
        input: [
          { role: "user", content: [{ type: "input_text", text: `任务 ${i}` }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "x" }] },
        ],
      }
      markEscalated(conversationKey(JSON.stringify(body)))
    }
    expect(await (await send()).text()).toContain("context_length_exceeded")
  } finally {
    stub.restore()
  }
})

test("loader：400 提到轮次但不是超限文案时不重试", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "第 3 轮的工具参数不合法" } }) }])
  try {
    const loader = await loaderFor({})
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    expect(res.status).toBe(400)
    expect(stub.seen).toHaveLength(1)
    expect(stub.seen[0].input.filter((it) => it.type === "function_call")).toHaveLength(40)
  } finally {
    stub.restore()
  }
})

test("升级链：折叠重试后仍超限 → 交回宿主压缩", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮，达到上限" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { maxTurns: 999 } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    // 两次都超限（网关按会话计数的情形）：第二次折叠无效，升级成 overflow 交宿主。
    expect(stub.seen).toHaveLength(2)
    expect(stub.seen[1].input.filter((it) => it.type === "function_call")).toHaveLength(12)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("context_length_exceeded")
  } finally {
    stub.restore()
  }
})

test("升级链：已经没得可折时直接交回宿主压缩", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  try {
    const loader = await loaderFor({})
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(12)),
    })
    expect(stub.seen).toHaveLength(1)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("context_length_exceeded")
  } finally {
    stub.restore()
  }
})

test("compact 模式：请求体不折叠，超限交回宿主压缩", async () => {
  expect(resolveTurnGuard().onLimit).toBe("fold")
  expect(resolveTurnGuard({ onLimit: "compact" }).onLimit).toBe("compact")
  expect(resolveTurnGuard({ onLimit: "nonsense" }).onLimit).toBe("fold")

  const body = responsesBody(120)
  const out = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard({ onLimit: "compact" })))
  expect(out.input).toEqual(body.input)

  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮，达到上限" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { onLimit: "compact" } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    // 不自己重试：只打一次网关，把超限伪装成上下文溢出交回宿主。
    expect(stub.seen).toHaveLength(1)
    expect(stub.seen[0].input.filter((it) => it.type === "function_call")).toHaveLength(120)
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain("context_length_exceeded")
    expect(text).toContain("reduce the length of the messages")
  } finally {
    stub.restore()
  }
})

test("compact 模式：与轮数无关的 400 原样返回", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "bad tool schema" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: { onLimit: "compact" } })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(40)),
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("bad tool schema")
  } finally {
    stub.restore()
  }
})

test("loader：关闭轮次守护后不折叠也不重试", async () => {
  const stub = stubFetch([{ status: 400, body: JSON.stringify({ error: { message: "当前会话模型已回复 100 轮" } }) }])
  try {
    const loader = await loaderFor({ turnGuard: false })
    const res = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responsesBody(120)),
    })
    expect(res.status).toBe(400)
    expect(stub.seen).toHaveLength(1)
    expect(stub.seen[0].input).toHaveLength(601)
  } finally {
    stub.restore()
  }
})
