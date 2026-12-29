import type { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import type { ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import { decodeDesktopSimulationReport } from './desktopSimulationReport'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'

type Progress = (progress: ScheduleSimulationProgress) => void
interface Simulator {
  memory: WebAssembly.Memory
  riic_input(size: number): number
  riic_run(observe: number): number
  riic_valuation(): number
  riic_output(): number
  riic_length(): number
  riic_release(): void
}

// Each worker keeps its own compiled module and instance. An instance is never
// shared with another worker or entered recursively from a progress callback.
let compiled: WebAssembly.Module | undefined
let loading: Promise<void> | undefined
let engine: Simulator | undefined
let busy = false
let notify: Progress | undefined
let lastProgress = 0
let activity: ScheduleSimulationProgress['activity']

function progress(elapsedHours: number, warmupHours: number, totalHours: number, offset: number, length: number) {
  if (!notify) return
  const now = performance.now()
  if (!length && elapsedHours < totalHours && now - lastProgress < 100) return
  lastProgress = now
  if (length) {
    activity = JSON.parse(new TextDecoder().decode(new Uint8Array(engine!.memory.buffer, offset >>> 0, length >>> 0)))
  }
  notify({ activity, phase: elapsedHours < warmupHours ? 'warmup' : 'sampling', elapsedHours, warmupHours, totalHours })
}

export function initRustSimulation(bytes: Uint8Array) {
  if (busy) throw new Error('仿真期间不能替换 Rust 内核')
  compiled = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>)
  engine = undefined
}

function loadLocalModule() {
  // Node runs synchronous benchmarks, diagnostics and reference tests. They
  // read the local build, never an asset from a running web application.
  if (typeof process === 'undefined' || !process.versions?.node || !process.getBuiltinModule) return
  const fs = process.getBuiltinModule('node:fs')
  initRustSimulation(fs.readFileSync('rust/simulator/target/wasm32-unknown-unknown/release/riic_simulator.wasm'))
}

async function loadBrowserModule() {
  const url = new URL('../../rust/simulator/target/wasm32-unknown-unknown/release/riic_simulator.wasm', import.meta.url)
  const response = await fetch(url)
  if (!response.ok) throw new Error('Rust 仿真内核加载失败，HTTP ' + response.status)
  compiled = await WebAssembly.compile(await response.arrayBuffer())
}

export async function ensureRustSimulation(): Promise<void> {
  if (!compiled) loadLocalModule()
  if (!compiled) {
    loading ??= loadBrowserModule().finally(() => { loading = undefined })
    await loading
  }
  instance()
}

function instance(): Simulator {
  if (!compiled) loadLocalModule()
  if (!compiled) throw new Error('Rust 仿真内核尚未加载')
  engine ??= new WebAssembly.Instance(compiled, { riic: { progress, now: () => performance.now() } }).exports as unknown as Simulator
  return engine
}

function evaluate(payload: unknown, entry: 'riic_run' | 'riic_valuation', onProgress?: Progress): ArrayBuffer {
  if (busy) throw new Error('当前 Rust 仿真尚未完成')
  const wasm = instance()
  busy = true
  notify = onProgress
  lastProgress = -Infinity
  try {
    const input = new TextEncoder().encode(JSON.stringify(payload))
    const start = wasm.riic_input(input.byteLength) >>> 0
    new Uint8Array(wasm.memory.buffer, start, input.byteLength).set(input)
    const status = entry === 'riic_run' ? wasm.riic_run(onProgress ? 1 : 0) : wasm.riic_valuation()
    // Rust may grow memory while allocating, which detaches all old views.
    // Take ownership before releasing Rust's buffer or reusing the instance.
    const data = new Uint8Array(wasm.memory.buffer, wasm.riic_output() >>> 0, wasm.riic_length() >>> 0).slice()
    wasm.riic_release()
    if (status !== 0) throw new Error(new TextDecoder().decode(data))
    return data.buffer
  } catch (error) {
    // A trap or a throwing progress callback can leave Rust in the middle of
    // a borrow. Retain only the compiled module for the next independent job.
    engine = undefined
    throw error
  } finally {
    busy = false
    notify = undefined
    activity = undefined
  }
}

export function runRustSimulation(payload: unknown, onProgress?: Progress, recorder = new WorkerSegmentRecorder(), timeline?: SegmentTimelineIndex) {
  return decodeDesktopSimulationReport(evaluate(payload, 'riic_run', onProgress), recorder, timeline)
}

export function runRustValuation<T>(payload: unknown): T {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(evaluate(payload, 'riic_valuation'))) as T
}
