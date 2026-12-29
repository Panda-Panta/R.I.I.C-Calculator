import type { ScheduleSimulationProgress } from '../simulator/scheduleSimulation'

// Only the installed WebView maps these endpoints. Ordinary web pages never
// submit workspaces to a server and run the Rust WebAssembly module locally.
export function isDesktopSimulationHost(): boolean {
  return globalThis.location?.origin === 'https://app.riic'
}

function request(action: 'simulate' | 'progress' | 'cancel', job: string, body = '{}', signal?: AbortSignal) {
  if (!isDesktopSimulationHost()) throw new Error('桌面仿真服务只能在本地工作台使用')
  return fetch(`riic-local://simulation/__riic/${action}`, {
    method: 'POST',
    mode: 'cors',
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json', 'X-RIIC-Job': job },
    body, signal,
  })
}

export function cancelDesktopSimulation(job: string) {
  // Worker termination ends the web request. The host also needs the job ID
  // to release the child process, including when the plan changes mid-run.
  void request('cancel', job).catch(() => {})
}

function validProgress(p: ScheduleSimulationProgress) {
  return (p.phase === 'sampling' || p.phase === 'warmup') &&
    Number.isFinite(p.totalHours) && p.totalHours > 0 && Number.isFinite(p.warmupHours) &&
    p.warmupHours >= 0 && p.warmupHours <= p.totalHours && Number.isFinite(p.elapsedHours) &&
    p.elapsedHours >= 0 && p.elapsedHours <= p.totalHours + 1e-8
}

export async function requestDesktopSimulation(
  job: string, payload: string, onProgress: (progress: ScheduleSimulationProgress) => void,
): Promise<ArrayBuffer> {
  let last = -1
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout>
  async function poll() {
    try {
      const response = await request('progress', job, '{}', signal)
      if (response.status === 200) {
        const status = await response.json() as ScheduleSimulationProgress
        if (!signal.aborted && validProgress(status) && status.elapsedHours > last) {
          last = status.elapsedHours
          onProgress(status)
        }
      }
    } catch {
      // The report request owns the result. A missing heartbeat never counts
      // as progress and the normal silence indicator remains effective.
    }
    if (!signal.aborted) timer = setTimeout(poll, 250)
  }
  timer = setTimeout(poll, 250)
  try {
    const response = await request('simulate', job, payload)
    if (!response.ok) {
      const detail = response.headers.get('Content-Type')?.startsWith('text/plain') ? (await response.text()).trim() : ''
      throw new Error(detail || `服务返回错误 ${response.status}，请检查桌面安装包是否完整`)
    }
    if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream') {
      throw new Error('桌面程序与仿真内核版本不匹配，请使用完整安装包')
    }
    return await response.arrayBuffer()
  } catch (error) {
    throw new Error('桌面 Rust 仿真失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}
