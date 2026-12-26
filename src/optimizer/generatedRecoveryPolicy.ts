import type { RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { compiledScheduleToRuntimeConfig } from '../scheduler/scheduleAdapter'
import { createRosterRuntimeFromOwnedConfig, type RuntimeConfig } from '../scheduler/rosterRuntime'
import { getMowerSourceRuntime } from '../scheduler/mowerSourceRuntime'

/** Keep a short mood window from inheriting another group member's early return. */
export function applyGeneratedRecoveryPolicy(workspace: RosterWorkspace): void {
  const schedule = compileRosterSchedule(workspace)
  if (schedule.diagnostics.some(d => d.severity === 'error')) return
  applyCompiledRecoveryPolicy(workspace, compiledScheduleToRuntimeConfig(schedule))
}

/** Returns whether the caller must recompile before using this column's schedule. */
export function applyCompiledRecoveryPolicy(workspace: RosterWorkspace, config: RuntimeConfig): boolean {
  // In a non-alpha schedule every positive lower limit comes from a position.
  // Workers excluded by these rules cannot gain a rest-in-full constraint.
  // A newly compiled config is used only to read the initial operator rules.
  const rules = config.mowerSourceRules
  const needsCheck = config.positions.some(position => (position.lowerLimit ?? 0) > 0 &&
    !rules?.workaholic.includes(position.primary) && !rules?.exhaustRequire.includes(position.primary) &&
    !rules?.restInFull.includes(position.primary))
  const operators = config.mowerAlpha || needsCheck
    ? Object.values(getMowerSourceRuntime(createRosterRuntimeFromOwnedConfig(config)).data.operators)
    : []
  const prior = workspace.mainPlan.conf.rest_in_full
  const resting = new Set(prior)
  const deduplicated = resting.size !== prior.length
  for (const op of operators) {
    if (!op.isHigh() || !op.group || op.room.startsWith('dorm') || op.lowerLimit <= 0 || op.workaholic || op.exhaustRequire || op.restInFull || op.restingPriority === 'standby') continue
    if (operators.some(peer => peer.group === op.group && peer.isHigh() && !peer.room.startsWith('dorm') && !peer.workaholic &&
      (peer.lowerLimit !== op.lowerLimit || peer.upperLimit !== op.upperLimit))) resting.add(op.name)
  }
  workspace.mainPlan.conf.rest_in_full = [...resting]
  return deduplicated || resting.size !== prior.length
}
