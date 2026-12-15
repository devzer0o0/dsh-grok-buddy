/**
 * 状态融合测试：插件事件流状态 × DSH 画在行里的状态点。
 *
 * 融合不是「有值就优先」，也不是「DSH 说 done 就永远覆盖」：
 * 已消费的完成记录，DSH 遗留的 done 不能让它重新庆祝。
 *
 * @module test/dsh-state.test
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dshRawStateOf, dshStateOf, fallbackPhase, mergePhase } from '../src/widget/dsh-state.js'

/** 只带一个状态点的行桩。 */
function row(state) {
  const dot = { getAttribute: (name) => (name === 'data-state' ? state : null) }
  return { querySelector: (selector) => (selector === '[data-state]' ? dot : null) }
}

const EMPTY_ROW = { querySelector: () => null }

test('DSH 的 done 会被认成完成', () => {
  assert.equal(dshStateOf(row('done')), 'done')
})

test('ongoing / warning / idle 各自对上', () => {
  assert.equal(dshStateOf(row('ongoing')), 'thinking')
  assert.equal(dshStateOf(row('warning')), 'waiting')
  assert.equal(dshStateOf(row('idle')), 'idle')
})

test('原始取值可读（诊断用）', () => {
  assert.equal(dshRawStateOf(row('ongoing')), 'ongoing')
  assert.equal(dshRawStateOf(EMPTY_ROW), null)
})

test('我们的强证据压过 DSH 的粗粒度信号', () => {
  for (const ours of ['working', 'waiting', 'thinking']) {
    assert.equal(mergePhase({ phase: ours, known: true, row: row('ongoing') }).phase, ours)
  }
})

test('blocked 只在有任务级停止证据时才压过 DSH 信号', () => {
  assert.equal(mergePhase({ phase: 'blocked', known: true, stopCertain: true, row: row('ongoing') }).phase, 'blocked')
  // 旧宿主只给了名字、没有证据：不能冒充「已确认的错误停止」
  const legacy = mergePhase({ phase: 'blocked', known: true, row: row('ongoing') })
  assert.equal(legacy.phase, 'idle')
  assert.equal(legacy.source, 'blocked-without-evidence')
  // 行里没有宿主状态点时，融合本身不参与判定：blocked 的可信度由调用方
  // 结合 stopCertain 决定（widget 的 displayOf 会把它降级为 idle）。
  assert.equal(mergePhase({ phase: 'blocked', known: true, row: EMPTY_ROW }).phase, 'blocked')
})

test('插件没有数据时用 DSH 的状态点兜底', () => {
  assert.equal(fallbackPhase(row('done')), 'done')
  assert.equal(fallbackPhase(row('ongoing')), 'thinking')
  assert.equal(fallbackPhase(row('warning')), 'waiting')
  assert.equal(fallbackPhase(EMPTY_ROW), 'idle')
})

test('DSH 说 done 而我们只有 idle：未消费时采信 DSH', () => {
  const merged = mergePhase({ phase: 'idle', known: true, consumed: false, row: row('done') })
  assert.equal(merged.phase, 'done')
  assert.equal(merged.source, 'dsh')
})

test('已消费的完成记录，DSH 遗留的 done 不能让它重新庆祝', () => {
  const merged = mergePhase({ phase: 'idle', known: true, consumed: true, row: row('done') })
  assert.equal(merged.phase, 'idle')
  assert.equal(merged.source, 'consumed')
})

test('DSH 说 idle 时以我们为准', () => {
  assert.equal(mergePhase({ phase: 'done', known: true, row: row('idle') }).phase, 'done')
})

test('没有状态点、或取值不认识时退回我们的', () => {
  assert.equal(mergePhase({ phase: 'working', known: true, row: EMPTY_ROW }).phase, 'working')
  assert.equal(mergePhase({ phase: 'idle', known: false, row: row('weird') }).phase, 'idle')
})

test('null / undefined 输入不炸', () => {
  assert.equal(dshStateOf(null), null)
  assert.equal(dshStateOf(undefined), null)
  assert.equal(fallbackPhase(null), 'idle')
  assert.equal(mergePhase({}).phase, 'idle')
  assert.equal(mergePhase(undefined).phase, 'idle')
})


// ── 0.3.0 StateDot 新增 error（失败完成）──────────────────────────────────

test('0.3.0 的 data-state="error" 映射成 blocked，并保留 dsh-error 来源', () => {
  assert.equal(dshStateOf(row('error')), 'blocked', '失败完成要显示感叹号')
  assert.equal(fallbackPhase(row('error')), 'blocked', '插件没有事件流时也能看到失败')
  const merged = mergePhase({ phase: 'idle', known: false, row: row('error') })
  assert.equal(merged.phase, 'blocked')
  assert.equal(merged.source, 'dsh-error', '这是宿主画出的展示证据，不是我们猜的 blocked')
  assert.equal(merged.dshState, 'error', '诊断保留原始取值')
})

test('error 与 done 不同：未读失败不庆祝，也不被 consumed 规则抹成 idle', () => {
  assert.notEqual(dshStateOf(row('error')), dshStateOf(row('done')))
  const merged = mergePhase({ phase: 'idle', known: true, consumed: true, row: row('error') })
  assert.equal(merged.phase, 'blocked')
})

test('新一轮的强证据（working / waiting / thinking）压过残留的 error 点', () => {
  for (const ours of ['working', 'waiting', 'thinking']) {
    assert.equal(mergePhase({ phase: ours, known: true, row: row('error') }).phase, ours)
  }
})
