import { shallowRef } from 'vue'
import type { TimelineDisplayInterval as Interval } from '../../workbench/timeline/timelineDisplay'

export interface TimelineBlock {
  item: Interval
  x: number
  right: number
}

// Match the DOM lane's clipped percentages, 6px padding and 1px borders.
// The content of a very short interval can overlap its neighbour.
export function projectTimelineBlocks(items: readonly Interval[], start: number, end: number, width: number) {
  if (end <= start || width <= 0) return []
  const unit = width / (end - start)
  return items.map(item => {
    const x = Math.round(Math.max(0, item.start - start) * unit)
    const right = Math.round((Math.min(end, item.end) - start) * unit)
    return { item, x, right: Math.max(x + 14, right) }
  })
}

export function timelineBlockAt(
  blocks: TimelineBlock[], x: number, y: number, height: number, active: string, hovered?: Interval | null,
) {
  if (y < 3 || y >= height - 4) return null
  let match: Interval | null = null
  // Highlighted operators paint last. Equal stacking order favours the later sibling.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (x < block.x || x >= block.right) continue
    const dx = Math.max(0, 3 - Math.min(x - block.x, block.right - x))
    const top = hovered === block.item ? 3 : 4
    if (y < top) continue
    const dy = Math.max(0, 3 - Math.min(y - top, height - 4 - y))
    if (dx * dx + dy * dy > 9) continue
    if (!active || active === block.item.operatorId) return block.item
    match ??= block.item
  }
  return match
}

type Palette = [string, string, string]
const colors: Record<string, Palette> = {
  manufacture: ['#064e3b', '#047857', '#10b981'],
  trading: ['#78350f', '#b45309', '#f59e0b'],
  power: ['#0c4a6e', '#0369a1', '#0ea5e9'],
  central: ['#4c1d95', '#6d28d9', '#8b5cf6'],
  resting: ['#312e81', '#4338ca', '#6366f1'],
  idle: ['#1e293b', '#1e293b', '#475569'],
  exhausted: ['#7f1d1d', '#991b1b', '#ef4444'],
  condensed: ['#334155', '#64748b', '#cbd5e1'],
}
const icons = { working: '💼', resting: '🛏️', exhausted: '⚠️', idle: '💤' }
const regular = '500 11px "Microsoft YaHei UI", "Microsoft YaHei", sans-serif'
const small = '9px "Microsoft YaHei UI", "Microsoft YaHei", sans-serif'
type Context = CanvasRenderingContext2D

/** Avatars belong to one chart, and only their users redraw after decoding. */
export function createTimelineBrush() {
  const images = new Map<string, ReturnType<typeof load>>()
  function load(url: string) {
    const ready = shallowRef<HTMLImageElement>()
    const image = new Image()
    image.onload = () => { ready.value = image }
    image.src = url
    return ready
  }
  function avatar(url: string) {
    let ready = images.get(url)
    if (!ready) {
      ready = load(url)
      images.set(url, ready)
    }
    return ready.value
  }

  // The shortest intervals contain only the border and fill. Reuse their
  // small backgrounds, particularly the repeated highlighted shadows.
  const tiles = new Map<string, HTMLCanvasElement>()
  let scale = 1
  const stripes = new Map<string, CanvasPattern>()
  function pattern(ctx: Context, name: string, palette: Palette) {
    const cached = stripes.get(name)
    if (cached) return cached
    const tile = document.createElement('canvas')
    const size = tile.width = tile.height = name === 'condensed' ? 14 : 23
    const brush = tile.getContext('2d')
    if (!brush) return palette[0]
    brush.fillStyle = palette[0]
    brush.fillRect(0, 0, size, size)
    brush.lineWidth = size / Math.sqrt(8)
    brush.strokeStyle = palette[1]
    for (const y of [-size, 0, size]) {
      brush.beginPath()
      brush.moveTo(0, y)
      brush.lineTo(size, size + y)
      brush.stroke()
    }
    const pattern = ctx.createPattern(tile, 'repeat')
    if (pattern) stripes.set(name, pattern)
    return pattern || palette[0]
  }

  function draw(ctx: Context, block: TimelineBlock, height: number, operator: boolean, active: boolean, hovered: boolean) {
    const { item } = block
    const x = block.x
    const width = block.right - x
    const y = hovered ? 3 : 4
    const h = height - 8
    const mid = y + h / 2
    const kind = item.condensedCount ? 'condensed' : item.status === 'working' ? item.roomType : item.status
    const palette = colors[kind]
    ctx.beginPath()
    ctx.roundRect(x + 0.5, y + 0.5, width - 1, h - 1, 2.5)
    if (active) {
      ctx.shadowColor = 'rgba(66,214,199,.7)'
      ctx.shadowBlur = 8 * scale
    }
    if (palette) {
      if (kind === 'exhausted' || kind === 'condensed') ctx.fillStyle = pattern(ctx, kind, palette)
      else if (kind === 'idle') ctx.fillStyle = palette[0]
      else {
        const color = ctx.createLinearGradient(x, y, x + width, y)
        color.addColorStop(0, palette[0])
        color.addColorStop(1, palette[1])
        ctx.fillStyle = color
      }
      ctx.fill()
    }
    ctx.strokeStyle = active ? '#fff' : palette?.[2] ?? 'rgba(255,255,255,.15)'
    if (item.status === 'idle') ctx.setLineDash([3, 3])
    ctx.stroke()
    if (item.status === 'idle') ctx.setLineDash([])
    if (active) ctx.shadowBlur = 0
    let room = width - 14
    if (room <= 0) return
    let left = x + 7
    ctx.fillStyle = '#fff'
    if (operator) {
      if (room < 12) return
      ctx.font = '10px sans-serif'
      ctx.fillText(icons[item.status], left, mid)
      left += 18
      room -= 18
    } else if (item.avatarUrl) {
      const img = avatar(item.avatarUrl)
      if (img) {
        const w = Math.min(room, 16)
        ctx.drawImage(img, 0, 0, img.naturalWidth * w / 16, img.naturalHeight, left, mid - 8, w, 16)
        left += 21
        room -= 21
      }
    }
    if (room < 8) return
    const duration = item.duration >= 3 && room > 26 ? item.duration.toFixed(1) + 'h' : ''
    const label = operator && !item.condensedCount ? item.roomName : item.operatorName || '空置'
    ctx.font = small
    const extra = duration ? ctx.measureText(duration).width + 9 : 0
    const available = Math.max(0, room - extra)
    ctx.font = regular
    let text = label
    if (ctx.measureText(text).width > available) {
      const chars = Array.from(text)
      let count = Math.min(chars.length - 1, Math.floor(available / 6))
      while (count > 0 && ctx.measureText(chars.slice(0, count).join('') + '…').width > available) count--
      const first = chars[0] ?? ''
      text = count > 0 ? chars.slice(0, count).join('') + '…' : ctx.measureText(first).width <= available ? first : ''
    }
    if (text) ctx.fillText(text, left, mid)
    if (duration && room >= extra) {
      const start = left + ctx.measureText(text).width + 9
      ctx.font = small
      ctx.fillStyle = 'rgba(255,255,255,.8)'
      ctx.fillText(duration, start, mid)
    }
  }

  function paint(ctx: Context, block: TimelineBlock, height: number, operator: boolean, active: boolean, hovered: boolean, ratio: number) {
    const { item } = block
    if (scale !== ratio) {
      scale = ratio
      tiles.clear()
    }
    if (block.right - block.x > 14 || hovered || item.condensedCount || item.status === 'exhausted') {
      return draw(ctx, block, height, operator, active, hovered)
    }
    const style = item.status === 'working' ? item.roomType : item.status
    const key = style + '/' + height + '/' + active
    let tile = tiles.get(key)
    if (!tile) {
      tile = document.createElement('canvas')
      tile.width = Math.ceil(38 * ratio)
      tile.height = Math.ceil(height * ratio)
      const brush = tile.getContext('2d')
      if (!brush) return draw(ctx, block, height, operator, active, hovered)
      brush.scale(ratio, ratio)
      draw(brush, { item, x: 12, right: 26 }, height, operator, active, false)
      tiles.set(key, tile)
    }
    ctx.drawImage(tile, block.x - 12, 0, tile.width / ratio, tile.height / ratio)
  }
  return { paint }
}
