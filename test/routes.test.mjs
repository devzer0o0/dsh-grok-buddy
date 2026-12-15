/**
 * HTTP 路由的集成测试（lib/index.js 的 apply()）。
 *
 * 用一个最小的假 ctx 把路由 handler 抓出来，再用假 req/res 打进去 ——
 * 不启真服务器，但走的是**真实**的 handler 代码与真实的 store 实现
 * （配色表 / 设置表落在临时目录，不碰 ~/.dsh）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../lib/index.js'

/** 造一个假 ctx：抓路由、抓事件、抓 effect。 */
function makeCtx() {
  const routes = new Map()
  const listeners = new Map()
  const effects = []
  const ctx = {
    logger: { warn: () => {} },
    webServer: {
      register: (route) => {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      tapIndex: (transform) => {
        effects.push(transform)
        return () => {}
      },
    },
    on: (event, handler) => {
      const list = listeners.get(event) || []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect: (factory) => {
      effects.push(factory())
      return () => {}
    },
    get: () => undefined,
  }
  return { ctx, routes, listeners, effects }
}

/** 造一个假请求：可选带 JSON 体。 */
function makeReq(method, body) {
  const req = new EventEmitter()
  req.method = method
  // 真实 IncomingMessage 有 destroy()：超限时 handler 会调它切断连接。
  req.destroy = () => {}
  if (body !== undefined) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    // 下一拍再喂数据，让 handler 先挂上监听
    setImmediate(() => {
      req.emit('data', raw)
      req.emit('end')
    })
  } else {
    setImmediate(() => req.emit('end'))
  }
  return req
}

/** 造一个假响应，收集状态码与体。 */
function makeRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      res.status = status
      res.headers = headers || {}
    },
    end(chunk) {
      if (typeof chunk === 'string') res.body += chunk
    },
  }
  return res
}

/** 打一次请求，等响应结束。 */
function call(handler, method, body) {
  return new Promise((resolve) => {
    const res = makeRes()
    const originalEnd = res.end.bind(res)
    res.end = (chunk) => {
      originalEnd(chunk)
      resolve({ status: res.status, headers: res.headers, body: res.body })
    }
    handler(makeReq(method, body), res)
  })
}

/** 每个用例一个独立的临时家目录，避免污染真实 ~/.dsh。 */
function withTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsgb-routes-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  return {
    dir,
    restore() {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function boot(services) {
  const { ctx, routes, listeners } = makeCtx()
  if (services !== undefined && services !== null) {
    ctx.get = (name) => services[name]
  }
  apply(ctx)
  return { routes, listeners }
}

test('state.json：GET 返回快照，POST 405 且带 Allow 头', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/state.json')
    assert.equal(typeof handler, 'function')

    const ok = await call(handler, 'GET')
    assert.equal(ok.status, 200)
    const body = JSON.parse(ok.body)
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.sessions))
    assert.equal(typeof body.now, 'number')

    const bad = await call(handler, 'POST', {})
    assert.equal(bad.status, 405)
    assert.equal(bad.headers.Allow, 'GET, HEAD, POST')
  } finally {
    home.restore()
  }
})

test('state.json：折入事件后快照里能看到相位', async () => {
  const home = withTempHome()
  try {
    const { routes, listeners } = boot()
    const onEvent = listeners.get('session/event')[0]
    onEvent({ id: 's1', header: { cwd: '/tmp/proj' } }, { type: 'turn/start', seq: 1, data: { turn: 1 } })

    const res = await call(routes.get('/dsh-grok-buddy/state.json'), 'GET')
    const body = JSON.parse(res.body)
    assert.equal(body.sessions.length, 1)
    assert.equal(body.sessions[0].id, 's1')
    assert.equal(body.sessions[0].phase, 'thinking')
    assert.equal(body.sessions[0].turnKey, 's1#1')
  } finally {
    home.restore()
  }
})

test('probe-control.json：只接受 POST，arm/disarm 与非法 ms', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/probe-control.json')

    const get = await call(handler, 'GET')
    assert.equal(get.status, 405)

    const arm = await call(handler, 'POST', { action: 'arm', ms: 5_000 })
    assert.equal(arm.status, 200)
    assert.equal(JSON.parse(arm.body).ok, true)

    const badMs = await call(handler, 'POST', { action: 'arm', ms: -1 })
    assert.equal(badMs.status, 400)
    assert.match(JSON.parse(badMs.body).error, /ms/)

    const badAction = await call(handler, 'POST', { action: 'nope' })
    assert.equal(badAction.status, 400)

    const disarm = await call(handler, 'POST', { action: 'disarm' })
    assert.equal(disarm.status, 200)
    assert.equal(JSON.parse(disarm.body).ok, true)
  } finally {
    home.restore()
  }
})

test('probe.json：窗口没开时 POST 采样被 409 拒绝，开了才收', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const probe = routes.get('/dsh-grok-buddy/probe.json')
    const control = routes.get('/dsh-grok-buddy/probe-control.json')

    const closed = await call(probe, 'POST', { build: 'x', rows: [] })
    assert.equal(closed.status, 409)
    assert.match(JSON.parse(closed.body).error, /窗口未打开/)

    await call(control, 'POST', { action: 'arm', ms: 5_000 })
    const accepted = await call(probe, 'POST', { build: 'x', rows: [{ sessionId: 's1' }] })
    assert.equal(accepted.status, 200)
    assert.equal(JSON.parse(accepted.body).accepted, true)

    const read = await call(probe, 'GET')
    const body = JSON.parse(read.body)
    assert.equal(body.windowOpen, true)
    assert.equal(body.probe.build, 'x')
    assert.equal(body.probe.rows.length, 1)
  } finally {
    home.restore()
  }
})

test('probe.json：非法 JSON 与超大请求体分别 400 / 413', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const probe = routes.get('/dsh-grok-buddy/probe.json')

    const bad = await call(probe, 'POST', 'not json')
    assert.equal(bad.status, 400)

    const huge = await call(probe, 'POST', 'x'.repeat(300 * 1024))
    assert.equal(huge.status, 413)
  } finally {
    home.restore()
  }
})

test('colors.json：GET 读表，POST 缺 workspaceId 400，写成功后可读回', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/colors.json')

    const empty = await call(handler, 'GET')
    assert.equal(empty.status, 200)
    const emptyBody = JSON.parse(empty.body)
    assert.equal(emptyBody.ok, true)
    assert.deepEqual(emptyBody.projects, {})
    assert.match(emptyBody.file, /colors\.json$/)

    const missing = await call(handler, 'POST', { color: '#ff0000' })
    assert.equal(missing.status, 400)
    assert.match(JSON.parse(missing.body).error, /workspaceId/)

    const saved = await call(handler, 'POST', { workspaceId: 'ws-1', color: '#ff263c' })
    assert.equal(saved.status, 200)
    assert.equal(JSON.parse(saved.body).projects['ws-1'], '#ff263c')

    const reread = await call(handler, 'GET')
    assert.equal(JSON.parse(reread.body).projects['ws-1'], '#ff263c')
  } finally {
    home.restore()
  }
})

test('colors.json：非法颜色被拒，不写进表', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/colors.json')
    const bad = await call(handler, 'POST', { workspaceId: 'ws-1', color: 'not-a-color' })
    assert.equal(bad.status, 400)
    const after = await call(handler, 'GET')
    assert.deepEqual(JSON.parse(after.body).projects, {})
  } finally {
    home.restore()
  }
})

test('settings.json：GET 默认值，POST 只认白名单字段', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/settings.json')

    const initial = await call(handler, 'GET')
    const initialBody = JSON.parse(initial.body)
    assert.equal(initialBody.ok, true)
    assert.equal(initialBody.autoColorNewFolders, false)
    // 自动置顶默认开启：老设置文件缺字段时也保持开启。
    assert.equal(initialBody.autoPromoteActiveWorkspace, true)
    assert.equal(initialBody.baselineComplete, false)
    // 显示模式默认「只显示进行中」，最近 N 默认 5。
    assert.equal(initialBody.workspaceDisplayMode, 'active')
    assert.equal(initialBody.workspaceRecentLimit, 5)
    assert.deepEqual(initialBody.knownWorkspaces, [])

    const patched = await call(handler, 'POST', {
      autoColorNewFolders: true,
      autoPromoteActiveWorkspace: false,
      baselineComplete: true,
      knownWorkspaces: ['ws-1', 'ws-2'],
      // 不认识的字段必须被忽略，不能写进文件
      somethingElse: 'ignored',
    })
    assert.equal(patched.status, 200)
    const patchedBody = JSON.parse(patched.body)
    assert.equal(patchedBody.autoColorNewFolders, true)
    assert.equal(patchedBody.autoPromoteActiveWorkspace, false)
    assert.equal(patchedBody.baselineComplete, true)
    assert.deepEqual(patchedBody.knownWorkspaces, ['ws-1', 'ws-2'])
    assert.equal(patchedBody.somethingElse, undefined)

    const badType = await call(handler, 'POST', { autoColorNewFolders: 'yes' })
    assert.equal(badType.status, 400)
    assert.match(JSON.parse(badType.body).error, /布尔/)

    const badPromote = await call(handler, 'POST', { autoPromoteActiveWorkspace: 'yes' })
    assert.equal(badPromote.status, 400)
    assert.match(JSON.parse(badPromote.body).error, /布尔/)

    // 显示模式：只认三个枚举值
    const mode = await call(handler, 'POST', { workspaceDisplayMode: 'recent-sessions' })
    assert.equal(mode.status, 200)
    assert.equal(JSON.parse(mode.body).workspaceDisplayMode, 'recent-sessions')
    const badMode = await call(handler, 'POST', { workspaceDisplayMode: 'everything' })
    assert.equal(badMode.status, 400)
    assert.match(JSON.parse(badMode.body).error, /workspaceDisplayMode/)

    // 最近 N：1..50 的整数
    const limit = await call(handler, 'POST', { workspaceRecentLimit: 12 })
    assert.equal(limit.status, 200)
    assert.equal(JSON.parse(limit.body).workspaceRecentLimit, 12)
    for (const bad of [0, 51, 3.5, '7']) {
      const rejected = await call(handler, 'POST', { workspaceRecentLimit: bad })
      assert.equal(rejected.status, 400, '非法 N 必须被拒: ' + String(bad))
      assert.match(JSON.parse(rejected.body).error, /workspaceRecentLimit/)
    }

    // 落盘后重新读：模式与 N 都还在（重启不丢）
    const reread = await call(handler, 'GET')
    const rereadBody = JSON.parse(reread.body)
    assert.equal(rereadBody.workspaceDisplayMode, 'recent-sessions')
    assert.equal(rereadBody.workspaceRecentLimit, 12)
  } finally {
    home.restore()
  }
})

test('recent.json：没有会话服务时安静降级为 available:false', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/recent.json')
    const res = await call(handler, 'GET')
    assert.equal(res.status, 200, '拿不到数据源也不能 5xx')
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(body.available, false)
    assert.deepEqual(body.sessions, [])
    assert.equal(body.limit, 5)

    const post = await call(handler, 'POST', {})
    assert.equal(post.status, 405)
  } finally {
    home.restore()
  }
})

test('recent.json：按 updatedAt 降序，剔除 subagent / 空白 / 无 cwd 的会话', async () => {
  const home = withTempHome()
  try {
    const sessions = [
      { sessionId: 'old', updatedAt: 100, cwd: '/p/a', running: false },
      { sessionId: 'new', updatedAt: 900, cwd: '/p/b', running: true },
      { sessionId: 'mid', updatedAt: 500, cwd: '/p/a', running: false },
      { sessionId: 'sub', updatedAt: 950, cwd: '/p/a', origin: 'subagent' },
      { sessionId: 'blank', updatedAt: 940, cwd: '/p/a', blank: true },
      { sessionId: 'cold', updatedAt: 930, cwd: '' },
    ]
    const { routes } = boot({ sessionController: { list: () => sessions } })
    const handler = routes.get('/dsh-grok-buddy/recent.json')
    const res = await call(handler, 'GET')
    const body = JSON.parse(res.body)
    assert.equal(body.available, true)
    assert.equal(body.source, 'sessionController')
    assert.deepEqual(body.sessions.map((row) => row.id), ['new', 'mid', 'old'])
    assert.equal(body.sessions[0].running, true)
    assert.equal(body.sessions[1].running, false)
  } finally {
    home.restore()
  }
})

test('recent.json：已归档的会话不占「最近 N」名额', async () => {
  const home = withTempHome()
  try {
    // 宿主侧栏默认把归档会话整条隐藏，它们占掉名额就会让「最近 5 条」只显示 4 条。
    const sessions = []
    for (let i = 0; i < 8; i += 1) {
      sessions.push({ sessionId: 's' + i, updatedAt: 1000 - i, cwd: '/p/x' })
    }
    const { routes } = boot({
      sessionController: { list: () => sessions },
      workspaceRegistry: {
        list: () => [],
        archivedSessionIds: ['s0', 's2'],
      },
    })
    const recent = routes.get('/dsh-grok-buddy/recent.json')
    const body = JSON.parse((await call(recent, 'GET')).body)
    assert.equal(body.available, true)
    assert.deepEqual(body.sessions.map((row) => row.id), ['s1', 's3', 's4', 's5', 's6'])
  } finally {
    home.restore()
  }
})

test('recent.json：拿不到归档信息时不做归档过滤', async () => {
  const home = withTempHome()
  try {
    const sessions = []
    for (let i = 0; i < 6; i += 1) {
      sessions.push({ sessionId: 's' + i, updatedAt: 1000 - i, cwd: '/p/x' })
    }
    const { routes } = boot({
      sessionController: { list: () => sessions },
      workspaceRegistry: { list: () => [] },
    })
    const recent = routes.get('/dsh-grok-buddy/recent.json')
    const body = JSON.parse((await call(recent, 'GET')).body)
    assert.deepEqual(body.sessions.map((row) => row.id), ['s0', 's1', 's2', 's3', 's4'])
  } finally {
    home.restore()
  }
})

test('recent.json：N 由设置决定，改设置后立刻按新 N 截断', async () => {
  const home = withTempHome()
  try {
    const sessions = []
    for (let i = 0; i < 10; i += 1) {
      sessions.push({ sessionId: 's' + i, updatedAt: 1000 - i, cwd: '/p/x' })
    }
    const { routes } = boot({ sessionController: { list: () => sessions } })
    const recent = routes.get('/dsh-grok-buddy/recent.json')
    const settings = routes.get('/dsh-grok-buddy/settings.json')

    const first = JSON.parse((await call(recent, 'GET')).body)
    assert.equal(first.sessions.length, 5, '默认 5 个')

    await call(settings, 'POST', { workspaceRecentLimit: 2 })
    const second = JSON.parse((await call(recent, 'GET')).body)
    assert.equal(second.limit, 2)
    assert.deepEqual(second.sessions.map((row) => row.id), ['s0', 's1'])
  } finally {
    home.restore()
  }
})

test('recent.json：sessionQuery 的 header 形状也能用 createdAt 兜底排序', async () => {
  const home = withTempHome()
  try {
    const list = [
      { header: { id: 'a', createdAt: 10 } },
      { header: { id: 'b', createdAt: 30 } },
    ]
    const { routes } = boot({ sessionQuery: { listSessions: () => list } })
    const handler = routes.get('/dsh-grok-buddy/recent.json')
    const body = JSON.parse((await call(handler, 'GET')).body)
    assert.equal(body.source, 'sessionQuery')
    assert.deepEqual(body.sessions.map((row) => row.id), ['b', 'a'])
  } finally {
    home.restore()
  }
})

test('auto-color.json：只接受 POST，未开启 / 基线未建 / 已有色 / 正常分配', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const auto = routes.get('/dsh-grok-buddy/auto-color.json')
    const settings = routes.get('/dsh-grok-buddy/settings.json')

    const get = await call(auto, 'GET')
    assert.equal(get.status, 405)

    const badId = await call(auto, 'POST', { workspaceId: '' })
    assert.equal(badId.status, 400)

    // 开关关着
    const off = await call(auto, 'POST', { workspaceId: 'ws-new' })
    assert.equal(off.status, 409)
    assert.match(JSON.parse(off.body).error, /未开启/)

    // 开关开着但基线没建
    await call(settings, 'POST', { autoColorNewFolders: true })
    const noBaseline = await call(auto, 'POST', { workspaceId: 'ws-new' })
    assert.equal(noBaseline.status, 409)
    assert.match(JSON.parse(noBaseline.body).error, /基线/)

    // 基线建好：正常分配一个颜色
    await call(settings, 'POST', { baselineComplete: true })
    const assigned = await call(auto, 'POST', { workspaceId: 'ws-new' })
    assert.equal(assigned.status, 200)
    const assignedBody = JSON.parse(assigned.body)
    assert.equal(assignedBody.ok, true)
    assert.match(assignedBody.color, /^#[0-9a-f]{6}$/)

    // 重复请求：返回原色，不覆盖
    const again = await call(auto, 'POST', { workspaceId: 'ws-new' })
    assert.equal(again.status, 200)
    const againBody = JSON.parse(again.body)
    assert.equal(againBody.existing, true)
    assert.equal(againBody.color, assignedBody.color)
  } finally {
    home.restore()
  }
})

test('workspaces.json：宿主没有 workspace 服务时 501', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const handler = routes.get('/dsh-grok-buddy/workspaces.json')
    const res = await call(handler, 'GET')
    assert.equal(res.status, 501)
    assert.match(JSON.parse(res.body).error, /workspaceRegistry/)
  } finally {
    home.restore()
  }
})

test('session/event 的 turn/start 会把新会话所属文件夹置顶', async () => {
  const home = withTempHome()
  try {
    const { ctx, listeners } = makeCtx()
    const order = [
      { id: 'ws-a', sessionIds: ['s1'] },
      { id: 'ws-b', sessionIds: ['s2'] },
    ]
    const calls = []
    ctx.get = (serviceName) =>
      serviceName === 'workspaceRegistry'
        ? {
            list: () => order.map((entry) => ({ id: entry.id, sessionIds: entry.sessionIds.slice() })),
            insertBefore: async (id, beforeId) => {
              calls.push([id, beforeId])
              const from = order.findIndex((entry) => entry.id === id)
              const [moved] = order.splice(from, 1)
              const to = order.findIndex((entry) => entry.id === beforeId)
              order.splice(to, 0, moved)
              return order.map((entry) => entry.id)
            },
          }
        : undefined
    apply(ctx)

    const emit = (sessionId) => {
      for (const handler of listeners.get('session/event') || []) {
        handler({ id: sessionId, header: { id: sessionId } }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
      }
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

    // s1 属于 ws-a，而 ws-a 已经在第一位 → 不该写盘。
    emit('s1')
    await settle()
    assert.deepEqual(calls, [])

    // s2 属于 ws-b → 把 ws-b 移到 ws-a 之前。
    emit('s2')
    await settle()
    assert.deepEqual(calls, [['ws-b', 'ws-a']])
    assert.deepEqual(order.map((entry) => entry.id), ['ws-b', 'ws-a'])

    // 同一会话继续跑 → 不再移动。
    emit('s2')
    await settle()
    assert.equal(calls.length, 1)
  } finally {
    home.restore()
  }
})

test('workspaces.json：宿主提供 list() 时返回全量名册', async () => {
  const home = withTempHome()
  try {
    const { ctx, routes } = makeCtx()
    ctx.get = (serviceName) =>
      serviceName === 'workspaceRegistry'
        ? {
            list: () => [
              { id: 'ws-a', sessionIds: ['s1', 's2'] },
              { id: 'ws-b', sessionIds: [] },
            ],
          }
        : undefined
    apply(ctx)

    const res = await call(routes.get('/dsh-grok-buddy/workspaces.json'), 'GET')
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(body.available, true)
    assert.equal(body.source, 'host')
    assert.deepEqual(body.workspaces, ['ws-a', 'ws-b'])
    // members 是数组（每项 { workspaceId, sessionIds, known }），不是 map。
    assert.deepEqual(body.members, [
      { workspaceId: 'ws-a', sessionIds: ['s1', 's2'], known: true },
      { workspaceId: 'ws-b', sessionIds: [], known: true },
    ])
    assert.equal(body.membersReady, true)
  } finally {
    home.restore()
  }
})

test('widget.js：路由每次读盘，返回 JS 与 no-store', async () => {
  const home = withTempHome()
  try {
    const { routes } = boot()
    const res = await call(routes.get('/dsh-grok-buddy/widget.js'), 'GET')
    assert.equal(res.status, 200)
    assert.match(res.headers['Content-Type'], /javascript/)
    assert.equal(res.headers['Cache-Control'], 'no-store')
    assert.ok(res.body.length > 1000)
  } finally {
    home.restore()
  }
})

test('index-inject：推一条 head 里的 script 行', () => {
  const home = withTempHome()
  try {
    const { listeners } = boot()
    const table = []
    for (const handler of listeners.get('webserver/index-inject') || []) handler(table)
    assert.equal(table.length, 1)
    assert.equal(table[0].kind, 'script')
    assert.equal(table[0].placement, 'head')
    assert.match(table[0].text, /dsh-grok-buddy\/widget\.js/)
  } finally {
    home.restore()
  }
})


// ── 0.3.0 兼容：origin / side、pinned、成员过滤 ─────────────────────────────

test('recent.json：0.3.0 side 会话不占最近 N 名额，rewind 仍是正常会话', async () => {
  const home = withTempHome()
  try {
    const sessions = [
      { sessionId: 'side-new', updatedAt: 999, cwd: '/p/a', origin: 'side', parentSessionId: 's0' },
      { sessionId: 'normal', updatedAt: 500, cwd: '/p/a', origin: undefined },
      { sessionId: 'rewind', updatedAt: 400, cwd: '/p/a', origin: 'rewind' },
      { sessionId: 'sub', updatedAt: 990, cwd: '/p/a', origin: 'subagent' },
    ]
    const { routes } = boot({ sessionController: { list: () => sessions } })
    const body = JSON.parse((await call(routes.get('/dsh-grok-buddy/recent.json'), 'GET')).body)
    assert.deepEqual(body.sessions.map((row) => row.id), ['normal', 'rewind'], 'side 与 subagent 都要剔除，rewind 保留')
  } finally {
    home.restore()
  }
})

test('recent.json：旧形状 header.origin 也能识别 side / subagent', async () => {
  const home = withTempHome()
  try {
    const list = [
      { header: { id: 'side', createdAt: 300, origin: 'side' } },
      { header: { id: 'ok', createdAt: 100, origin: 'rewind' } },
      { header: { id: 'sub', createdAt: 200, origin: 'subagent' } },
    ]
    const { routes } = boot({ sessionQuery: { listSessions: () => list } })
    const body = JSON.parse((await call(routes.get('/dsh-grok-buddy/recent.json'), 'GET')).body)
    assert.deepEqual(body.sessions.map((row) => row.id), ['ok'])
  } finally {
    home.restore()
  }
})

test('recent.json：置顶会话不占最近 N 名额，但始终出现在 pinned 里', async () => {
  const home = withTempHome()
  try {
    const sessions = []
    for (let i = 0; i < 8; i += 1) {
      sessions.push({ sessionId: 's' + i, updatedAt: 1000 - i, cwd: '/p/x' })
    }
    const { routes } = boot({
      sessionController: { list: () => sessions },
      workspaceRegistry: { list: () => [], pinnedSessionIds: ['s7'] },
    })
    const body = JSON.parse((await call(routes.get('/dsh-grok-buddy/recent.json'), 'GET')).body)
    assert.deepEqual(body.sessions.map((row) => row.id), ['s0', 's1', 's2', 's3', 's4'])
    assert.deepEqual(body.pinned, ['s7'], '落选最近 N 的置顶会话也要交给页面保留')
  } finally {
    home.restore()
  }
})

test('workspaces.json：members 里剔除 subagent / side 成员', async () => {
  const home = withTempHome()
  try {
    const { ctx, routes } = makeCtx()
    ctx.get = (name) => {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [
            { id: 'ws-a', sessionIds: ['s1', 'side1', 'sub1', 's2'] },
            { id: 'ws-b', sessionIds: [] },
          ],
        }
      }
      if (name === 'sessionController') {
        return {
          list: () => [
            { sessionId: 's1', updatedAt: 1, cwd: '/p', blank: false },
            { sessionId: 'side1', updatedAt: 2, cwd: '/p', origin: 'side' },
            { sessionId: 'sub1', updatedAt: 3, cwd: '/p', origin: 'subagent' },
            { sessionId: 's2', updatedAt: 4, cwd: '/p', origin: 'rewind' },
          ],
        }
      }
      return undefined
    }
    apply(ctx)
    const body = JSON.parse((await call(routes.get('/dsh-grok-buddy/workspaces.json'), 'GET')).body)
    assert.deepEqual(body.members, [
      { workspaceId: 'ws-a', sessionIds: ['s1', 's2'], known: true },
      { workspaceId: 'ws-b', sessionIds: [], known: true },
    ])
  } finally {
    home.restore()
  }
})

test('workspaces.json：sessionController 不可用时成员表原样返回，不误删', async () => {
  const home = withTempHome()
  try {
    const { ctx, routes } = makeCtx()
    ctx.get = (name) =>
      name === 'workspaceRegistry'
        ? { list: () => [{ id: 'ws-a', sessionIds: ['s1', 's2'] }] }
        : undefined
    apply(ctx)
    const body = JSON.parse((await call(routes.get('/dsh-grok-buddy/workspaces.json'), 'GET')).body)
    assert.deepEqual(body.members, [{ workspaceId: 'ws-a', sessionIds: ['s1', 's2'], known: true }])
  } finally {
    home.restore()
  }
})


test('index-inject：0.3.0 的 scoped emit(table, peer) 下仍推一条 head script', () => {
  const home = withTempHome()
  try {
    const { listeners } = boot()
    const table = []
    // 0.3.0 的 webserver/index-inject 是 scoped emit，第二个参数是 PeerScope；
    // 插件只读 table，不能因为多了一个参数就漏注入。
    const peer = { kind: 'local' }
    for (const handler of listeners.get('webserver/index-inject') || []) handler(table, peer)
    assert.equal(table.length, 1)
    assert.equal(table[0].kind, 'script')
    assert.equal(table[0].placement, 'head')
  } finally {
    home.restore()
  }
})
