import { onBeforeUnmount, ref, toRaw, watch } from 'vue'
import { parseOperatorInventory, type OwnedOperatorInput } from '../../domain/operatorInventory'
import { normalizeProductionWeights } from '../../domain/productionWeights'
import { runSmartRoster, type SmartRosterProgress, type SmartRosterResult } from '../../optimizer/smartRoster'
import type { SmartRosterWorkerRequest, SmartRosterWorkerResponse } from '../../optimizer/smartRosterProtocol'
import { ensureRustSimulation } from '../rustSimulation'
import { normalizeSmartRosterComparisonOptions, type SmartRosterConfig } from '../settings'
import type { WorkbenchSession } from '../session'
import type { useRosterWorkbenchStore } from '../store'

type VerifiedRosterSnapshot = SmartRosterResult & { score: number }
const INVENTORY_STORAGE_KEY = 'arcinc-operator-inventory-v1'
const UNCONFIRMED_QUALITY = 'MAIN_ROSTER_QUALITY_UNCONFIRMED'

function draftQualityWarning(report: SmartRosterResult): string | null {
  const warnings = report.diagnostics.filter(d => d.code === UNCONFIRMED_QUALITY)
  if (!warnings.length) return null
  const reasons = new Set<string>()
  for (const warning of warnings) {
    const details = warning.message.replace(/^排班已完成演算，工休及收益质量仍待确认：/, '')
    for (const phrase of details.split('；')) {
      const reason = phrase.trim().replace(/。$/, '')
      if (reason.includes('insufficient available candidates or beds')) reasons.add('可用替补或床位不足')
      else if (reason) reasons.add(reason)
    }
  }
  if (reasons.has('存在普通干员疲劳占岗')) reasons.delete('存在疲劳占岗')
  const summary = [...reasons].slice(0, 3).join('、') || '缺少同次仿真的质量证据'
  return `工休及收益质量待确认，${summary}${reasons.size > 3 ? '等' : ''}。`
}

function isVerifiedIncumbent(report: SmartRosterResult | null | undefined): report is VerifiedRosterSnapshot {
  return report?.status === 'draft' && !!report.workspace && typeof report.score === 'number' && Number.isFinite(report.score) &&
    !!report.calculationReport?.summary && Number.isFinite(report.calculationReport.summary.totalScore82) &&
    !report.diagnostics.some(d => d.code === UNCONFIRMED_QUALITY)
}

/** Owns generation options, worker fallback, progress and adoption of verified rosters. */
export function useSmartRosterGeneration(store: ReturnType<typeof useRosterWorkbenchStore>, session: WorkbenchSession) {
  const { simSettings, operatorInventory, isCalculating, isGeneratingRoster, activeTab, calculationReport, calculationError, calculationStatus, simulationReport, timelineData, replaceStatusMessage } = session
  const smartRosterConfigModalOpen = ref(false)
  const generationProgress = ref<SmartRosterProgress | null>(null)
  const hasVerifiedIncumbent = ref(false)
  interface GenerationJob {
    worker: Worker | null
    entries: OwnedOperatorInput[]
    incumbent: VerifiedRosterSnapshot | null
    adopt: (report: SmartRosterResult) => void
  }
  let activeJob: GenerationJob | null = null
  function releaseWorker(job: GenerationJob): void {
    const worker = job.worker
    job.worker = null
    if (worker) {
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      worker.terminate()
    }
  }
  function stopGeneration(): void {
    const job = activeJob
    activeJob = null
    if (job) {
      job.incumbent = null
      releaseWorker(job)
    }
    isGeneratingRoster.value = false
    generationProgress.value = null
    hasVerifiedIncumbent.value = false
  }
  watch(() => simSettings.value.productionWeights, value => {
    const weights = normalizeProductionWeights(value)
    const current = normalizeProductionWeights(store.workspace.productionWeights)
    if ((Object.keys(weights) as Array<keyof typeof weights>).some(key => weights[key] !== current[key])) {
      if (activeJob) {
        stopGeneration()
        replaceStatusMessage.value = '产出加权系数已变更，自动排班计算已中止，请重新生成。'
      }
      store.workspace.productionWeights = weights
    }
  }, { deep: true, flush: 'sync' })
  watch(() => store.workspace, () => {
    if (!activeJob) return
    stopGeneration()
    replaceStatusMessage.value = '排班已变更，自动排班计算已中止，请重新生成。'
  }, { deep: true, flush: 'sync' })
  watch(operatorInventory, checkActiveInventory, { deep: true, flush: 'sync' })
  function onInventoryStorage(event: StorageEvent): void {
    if (event.key === INVENTORY_STORAGE_KEY || event.key === null) checkActiveInventory()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onInventoryStorage)
  onBeforeUnmount(() => {
    if (typeof window !== 'undefined') window.removeEventListener('storage', onInventoryStorage)
    stopGeneration()
  })

  function resolveGenerationInventory(): OwnedOperatorInput[] {
    if (operatorInventory.value.enabled && operatorInventory.value.valid && operatorInventory.value.entries.length > 0) {
      return operatorInventory.value.entries
    } else if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      const rawInv = localStorage.getItem(INVENTORY_STORAGE_KEY)
      if (rawInv) {
        try {
          const parsedInv = JSON.parse(rawInv)
          if (parsedInv.text) {
            const compiled = parseOperatorInventory(parsedInv.text)
            if (compiled.valid) {
              return compiled.entries
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return []
  }

  // Imported rows may be re-emitted by the settings panel with a new array identity.
  function checkActiveInventory(): void {
    const job = activeJob
    if (!job) return
    try {
      const current = resolveGenerationInventory()
      if (current.length === job.entries.length && job.entries.every((entry, index) => {
        const row = current[index]
        return row?.operator === entry.operator && row.elitePhase === entry.elitePhase && row.level === entry.level
      })) return
    } catch {
      // If the fallback storage is unreadable, the input can no longer be confirmed.
    }
    stopGeneration()
    replaceStatusMessage.value = '干员库已变更或无法读取，自动排班计算已中止，请重新生成。'
  }

  // Recheck before applying results because same-tab storage writes do not emit storage events.
  function isCurrentJob(job: GenerationJob): boolean {
    if (activeJob !== job) return false
    checkActiveInventory()
    return activeJob === job
  }

  function finishInterrupted(job: GenerationJob, error?: string): void {
    if (!isCurrentJob(job)) return
    const incumbent = job.incumbent
    stopGeneration()
    if (incumbent) {
      job.adopt(incumbent)
      replaceStatusMessage.value = `${error ?? '已结束优化'}，保留本次完整仿真确认的较优排班（加权预测：${incumbent.score.toFixed(1)} 分/日）。`
    } else {
      replaceStatusMessage.value = error ? `${error}。尚无可保留的已验证排班。` : '已中止自动排班计算。'
    }
  }

  function handleAutoGenerate(explicitConfig?: SmartRosterConfig): void {
    if (isCalculating.value || isGeneratingRoster.value) return
    replaceStatusMessage.value = null
    calculationError.value = null

    const inventoryEntries = resolveGenerationInventory()
    if (inventoryEntries.length === 0) {
      replaceStatusMessage.value = '无法自动生成排班：请先在「设置」子页面或点击「导入干员库」录入您持有的干员与练度。'
      return
    }

    const isVitest = typeof process !== 'undefined' && Boolean(process.env?.VITEST)
    if (explicitConfig || (isVitest && explicitConfig === undefined && !smartRosterConfigModalOpen.value)) {
      executeAutoGenerate(inventoryEntries, explicitConfig)
      return
    }

    smartRosterConfigModalOpen.value = true
  }

  function handleConfirmSmartRosterConfig(config: SmartRosterConfig): void {
    if (isCalculating.value || isGeneratingRoster.value) return
    smartRosterConfigModalOpen.value = false

    const inventoryEntries = resolveGenerationInventory()
    if (inventoryEntries.length === 0) {
      replaceStatusMessage.value = '无法自动生成排班：请先在「设置」子页面或点击「导入干员库」录入您持有的干员与练度。'
      return
    }

    executeAutoGenerate(inventoryEntries, config)
  }

  function executeAutoGenerate(inventoryEntries: OwnedOperatorInput[], config?: SmartRosterConfig): void {
    isGeneratingRoster.value = true
    generationProgress.value = {
      phase: 'building',
      phaseProgress: 0,
      label: '正在准备一键智能排班...',
    }

    const baseWorkspace = JSON.parse(JSON.stringify(toRaw(store.workspace)))
    const weights = normalizeProductionWeights(config?.productionWeights ?? simSettings.value.productionWeights)
    simSettings.value.productionWeights = weights
    baseWorkspace.productionWeights = weights
    const cleanEntries: OwnedOperatorInput[] = JSON.parse(JSON.stringify(inventoryEntries))
    const isVitest = typeof process !== 'undefined' && Boolean(process.env?.VITEST)
    const runOptions = {
      productionWeights: weights,
      seed: (config?.seed !== undefined && config.seed >= 0)
        ? config.seed
        : (simSettings.value.seed < 0 ? (isVitest ? 42 : Math.floor(Math.random() * 0xffffffff)) : simSettings.value.seed),
      branchCount: 1,

      simulationWarmupHours: config?.simulationWarmupHours ?? (isVitest ? 6 : 24),
      simulationSampleHours: config?.simulationSampleHours ?? (isVitest ? 18 : 72),
      ...normalizeSmartRosterComparisonOptions(config),
      droneTarget: config?.droneTarget ?? 'none',
      droneRoomId: config?.droneRoomId || undefined,
    }

    const onSmartRosterComplete = (report: SmartRosterResult): void => {
      if (report.status === 'draft' && report.workspace) {
        store.loadWorkspace(report.workspace)
        // Finish the persisted name sync before publishing this workspace's report.
        store.workspace.mainPlan.name = store.workspace.name
        const scoreStr = report.score !== null ? `（加权预测：${report.score.toFixed(1)} 分/日）` : ''
        const calculation = report.phases.calculation
        let optimizationNote = ''
        if (calculation?.status === 'limited') {
          const budgetReached = !calculation.libraryComplete || calculation.valuation?.stopReason === 'timeLimit' ||
            calculation.valuation?.stopReason === 'workLimit' || calculation.assignment && calculation.assignment.termination !== 'complete'
          optimizationNote = `${budgetReached ? '已到计算预算' : '分配计算受当前支持范围限制'}，采用完整仿真验证后的较优方案。`
        } else if (calculation?.status === 'invalid') {
          optimizationNote = runOptions.enableHighQualitySearch || runOptions.enableDeepSearch || runOptions.enableBackupGeneration || runOptions.enableMainOptimization
            ? '分配优化未完成，已采用完整仿真验证的方案。'
            : '分配优化未完成，已验证并保留初始方案。'
        } else if (calculation?.status === 'unsupported') {
          optimizationNote = '当前配置未进入制造组优化。'
        }
        const jointBackup = report.phases.jointBackup
        const comparison = jointBackup ?? report.phases.mainOptimization
        const comparisonLabel = jointBackup ? '联合主副表比较' : '持续优化'
        const comparisonWarning = report.diagnostics.filter(d =>
          d.code === 'MAIN_OPTIMIZATION_NO_QUALIFIED_RESULT' || d.code === 'MAIN_OPTIMIZATION_FAILED' ||
          d.code.startsWith('JOINT_BACKUP_') || d.code.startsWith('HIGH_QUALITY_')).map(d => d.message).join('；')
        let comparisonNote = ''
        if (comparison?.qualityRepaired) {
          comparisonNote = `${comparisonLabel}已采用工休完整性合格的方案。`
        } else if (comparison?.improved) {
          comparisonNote = `本次${comparisonLabel}额外提高 ${comparison.gain.toFixed(1)} 分/日。`
        } else if (comparison && comparison.termination !== 'invalid-budget') {
          comparisonNote = jointBackup ? '本次联合主副表比较未发现更高产出。' : '本次额外比较未发现更高产出。'
        }
        const qualityWarning = draftQualityWarning(report)
        if (qualityWarning) {
          const high = report.phases.highQuality
          let searchNote = ''
          if (high) {
            searchNote = `高优搜索额外仿真 ${high.simulations}/${high.budget} 次`
            if (high.neuralPicks) searchNote += `，神经网络优先安排 ${high.neuralPicks} 次`
            if (high.backupSimulations) searchNote += `，含 ${high.backupSimulations} 次条件副表比较`
            if (high.termination === 'interrupted') searchNote += '，比较中断'
            if (high.termination === 'time-budget') searchNote += '，已到时间预算'
            if (high.termination === 'invalid-budget') searchNote += '，预算无效'
            searchNote += '。'
          }
          replaceStatusMessage.value = `已保留排班草案${scoreStr}。${qualityWarning}${searchNote}`
        } else {
          replaceStatusMessage.value = comparisonWarning
            ? `${comparisonWarning} 当前保留排班${scoreStr}。`
            : `一键排班成功！已保留当前建筑与已配置干员，并采用完整仿真确认的排班${scoreStr}。${optimizationNote}${comparisonNote}`
        }
        simSettings.value.droneTarget = runOptions.droneTarget
        simSettings.value.droneRoomId = runOptions.droneRoomId
        simSettings.value.droneTradingRoomId = runOptions.droneTarget === 'trading' ? runOptions.droneRoomId : ''
        simSettings.value.useOperatorInventory = true
        activeTab.value = 'workbench'
        calculationReport.value = report.calculationReport ?? null
        simulationReport.value = null
        timelineData.value = null
        calculationError.value = null
        const outputLabel = qualityWarning ? '当前显示排班草案的仿真产出，质量待确认' : '当前显示本次排班验证产出'
        calculationStatus.value = report.calculationReport
          ? runOptions.fastScreening
            ? `${outputLabel}（高速粗排筛选，预热 ${runOptions.simulationWarmupHours} 小时，采样 ${runOptions.simulationSampleHours} 小时）。点击「计算产出」可按精确时钟完整仿真计算并生成时间轴。`
            : `${outputLabel}（预热 ${runOptions.simulationWarmupHours} 小时，采样 ${runOptions.simulationSampleHours} 小时）。点击「计算产出」可按收益设置独立计算并生成时间轴。`
          : '排班已生成。点击「计算产出」可按收益设置计算产出并生成时间轴。'
      } else {
        const msgs = report.diagnostics.map(d => d.message).join('；')
        replaceStatusMessage.value = `自动生成排班未成功：${msgs || '未能生成满足约束的方案'}`
      }
    }

    const job: GenerationJob = { worker: null, entries: cleanEntries, incumbent: null, adopt: onSmartRosterComplete }
    activeJob = job
    function rememberIncumbent(report: SmartRosterResult): void {
      if (activeJob !== job || !isVerifiedIncumbent(report)) return
      if (!job.incumbent || report.score >= job.incumbent.score) {
        job.incumbent = report
        hasVerifiedIncumbent.value = true
      }
    }
    function receiveProgress({ incumbent, ...progress }: SmartRosterProgress): void {
      if (activeJob !== job) return
      if (incumbent) rememberIncumbent(incumbent)
      generationProgress.value = progress
    }

    try {
      if (!isVitest && typeof Worker !== 'undefined') {
        const worker = new Worker(new URL('../../optimizer/smartRosterWorker.ts', import.meta.url), { type: 'module' })
        job.worker = worker
        worker.onmessage = (event: MessageEvent<SmartRosterWorkerResponse>) => {
          if (activeJob !== job) return
          if (event.data.type === 'progress') {
            receiveProgress(event.data.progress)
          } else if (event.data.type === 'incumbent') {
            rememberIncumbent(event.data.report)
          } else if (event.data.type === 'complete') {
            if (!isCurrentJob(job)) return
            // Release the snapshot before adopting its own workspace so that
            // the edit watcher cannot cancel a successful result application.
            stopGeneration()
            onSmartRosterComplete(event.data.report)
          } else if (event.data.type === 'error') {
            finishInterrupted(job, `自动排班生成失败：${event.data.error}`)
          }
        }
        worker.onerror = (err) => {
          finishInterrupted(job, `自动排班任务发生错误：${err.message || 'Worker 执行失败'}`)
        }
        worker.onmessageerror = () => finishInterrupted(job, '自动排班任务发生错误：无法读取 Worker 消息')
        worker.postMessage({
          base: baseWorkspace,
          entries: cleanEntries,
          options: runOptions,
        } satisfies SmartRosterWorkerRequest)
        return
      }
    } catch {
      releaseWorker(job)
      // Fall back to synchronous execution if Worker creation failed (e.g. in test environment)
    }

    async function runLocally(): Promise<void> {
      try {
        await ensureRustSimulation()
        // Cancellation, edits or a new generation can happen during startup.
        if (!isCurrentJob(job)) return
        const report = runSmartRoster(baseWorkspace, cleanEntries, runOptions, receiveProgress)
        if (!isCurrentJob(job)) return
        stopGeneration()
        onSmartRosterComplete(report)
      } catch (err: unknown) {
        finishInterrupted(job, `自动排班生成失败：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        if (activeJob === job) stopGeneration()
      }
    }
    void runLocally()
  }

  function handleAbortAutoGenerate(): void {
    if (activeJob) finishInterrupted(activeJob)
    else if (isGeneratingRoster.value) {
      stopGeneration()
      replaceStatusMessage.value = '已中止自动排班计算。'
    }
  }

  return { smartRosterConfigModalOpen, generationProgress, hasVerifiedIncumbent, handleAutoGenerate, handleConfirmSmartRosterConfig, handleAbortAutoGenerate }
}
