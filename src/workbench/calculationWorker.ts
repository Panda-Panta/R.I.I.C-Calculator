import type { CalculationBridgeOptions } from './calculationBridge'
import { runDesktopCalculation, runSimulationCalculation } from './simulationCalculation'
import { isDesktopSimulationHost } from './desktopSimulationClient'
import { ensureRustSimulation } from './rustSimulation'
import type { ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import type { RosterWorkspace } from '../domain/roster'
import { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'
import { buildTimelineData } from './timeline/timelineModel'
import type { SimulationActivity } from '../simulator/simulationActivity'
import { createCalculationResultSender, type CalculationResultAcknowledgement, type CalculationResultMessage } from './calculationResultTransport'

export interface CalculationProgress { label: string; fraction: number; activity?: SimulationActivity }
// A legacy client may send a single untagged request. Reuse requires distinct IDs,
// including on every ACK, since each result stream starts at sequence zero.
type RequestTag = { requestId?: number }
export type CalculationWorkerMessage = RequestTag & (
  | { type: 'progress'; progress: CalculationProgress }
  | CalculationResultMessage
  | { type: 'error'; error: string }
)

export type CalculationWorkerRequest = RequestTag & ({ workspace: RosterWorkspace; options: CalculationBridgeOptions; desktopJob?: string } | CalculationResultAcknowledgement)

const post = (message: CalculationWorkerMessage) => {
  if (message.type === 'result-chunk') {
    // Only these newly allocated buffers are disposable. Keep the report intact.
    const transfer: ArrayBuffer[] = []
    for (const record of message.records) if (record.kind === 'segment-run') transfer.push(record.values)
    if (transfer.length) return self.postMessage(message, { transfer })
  }
  self.postMessage(message)
}
let activeSender: ReturnType<typeof createCalculationResultSender> | undefined
let lastRequestId = -1
self.onmessage = async (event: MessageEvent<CalculationWorkerRequest>) => {
  const { requestId } = event.data
  const send = (message: CalculationWorkerMessage) => post(requestId === undefined ? message : { ...message, requestId })
  if ('type' in event.data && event.data.type === 'result-ack') {
    if (!activeSender || (requestId ?? 0) !== lastRequestId) return
    // Invalid ACKs reject the pending sendResult as well. Report the error once.
    try { activeSender.acknowledge(event.data.sequence) }
    catch (error) {
      activeSender = undefined
      send({ type: 'error', error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (!('workspace' in event.data) || activeSender || (requestId ?? 0) <= lastRequestId) {
    send({ type: 'error', error: '后台计算请求重复或无效' })
    return
  }
  lastRequestId = requestId ?? 0
  // This worker retains exclusive ownership of the report until the last ACK.
  const recorder = new WorkerSegmentRecorder()
  const sender = createCalculationResultSender(send, { prepareNext: true, recorder })
  activeSender = sender
  try {
    send({ type: 'progress', progress: { label: '正在准备排班与干员数据…', fraction: 0 } })
    const { workspace, options, desktopJob } = event.data
    const onProgress = (p: ScheduleSimulationProgress) => {
      const warmup = p.phase === 'warmup'
      const done = warmup ? p.elapsedHours : p.elapsedHours - p.warmupHours
      const total = warmup ? p.warmupHours : p.totalHours - p.warmupHours
      send({ type: 'progress', progress: {
        label: `正在${warmup ? '预热' : '采样'} ${done.toFixed(1)} / ${total.toFixed(1)} 小时`,
        fraction: Math.min(.99, p.elapsedHours / p.totalHours),
        activity: p.activity,
      } })
    }
    let result
    if (isDesktopSimulationHost()) {
      if (!desktopJob) throw new Error('桌面仿真缺少任务编号，请重新打开工作台')
      result = await runDesktopCalculation(desktopJob, workspace, options, onProgress, recorder)
    } else {
      await ensureRustSimulation()
      result = runSimulationCalculation(workspace, options, onProgress, new SegmentTimelineIndex(recorder))
    }
    send({ type: 'progress', progress: { label: '正在汇总产出报告…', fraction: .99 } })
    const timelineData = result.simulationReport ? buildTimelineData(result.simulationReport, recorder.timeline(result.simulationReport)) : null
    await sender.sendResult({ result, timelineData })
  } catch (error) {
    if (activeSender === sender) send({ type: 'error', error: error instanceof Error ? error.message : String(error) })
  } finally {
    if (activeSender === sender) activeSender = undefined
  }
}
