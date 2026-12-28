// A single calculation thread per mounted workbench. Preloading evaluates
// the module only. The first request still owns its inputs and its seed.
const IDLE_MS = 45_000

function openWorker(): Worker {
  return new Worker(new URL('./calculationWorker.ts', import.meta.url), { type: 'module' })
}

export function createCalculationWorkerSlot(canPreload: () => boolean) {
  let worker: Worker | undefined
  let used = false
  let pending: number | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined

  function cancelPreload() {
    if (pending === undefined) return
    window.cancelIdleCallback(pending)
    pending = undefined
  }

  function release() {
    cancelPreload()
    clearTimeout(expiry)
    expiry = undefined
    const old = worker
    worker = undefined
    used = false
    if (!old) return
    old.onmessage = null
    old.onerror = null
    old.onmessageerror = null
    old.terminate()
  }

  function park(thread: Worker) {
    // Remove closures over the previous request and ignore a stale idle callback
    // if the thread has already been checked out again.
    const retire = () => { if (expiry === timer && worker === thread) release() }
    const timer = setTimeout(retire, IDLE_MS)
    expiry = timer
    thread.onmessage = retire
    thread.onerror = retire
    thread.onmessageerror = retire
  }

  function preload() {
    if (worker || pending !== undefined || typeof Worker === 'undefined' ||
      typeof window.requestIdleCallback !== 'function' || typeof window.cancelIdleCallback !== 'function') return
    const id = window.requestIdleCallback(() => {
      if (pending !== id) return
      pending = undefined
      if (worker || document.hidden || !canPreload()) return
      try {
        worker = openWorker()
        park(worker)
      } catch {
        // If the background load is unavailable, let the actual request try
        // the normal constructor and report its own error.
        release()
      }
    }, { timeout: 1200 })
    pending = id
  }

  function acquire() {
    cancelPreload()
    const reused = used
    worker ??= openWorker()
    clearTimeout(expiry)
    expiry = undefined
    used = true
    return { worker, reused }
  }

  function finish(reusable: boolean) {
    if (worker && used && reusable && expiry === undefined) park(worker)
    else release()
  }

  return { preload, acquire, finish, current: (thread: Worker) => worker === thread && expiry === undefined }
}
