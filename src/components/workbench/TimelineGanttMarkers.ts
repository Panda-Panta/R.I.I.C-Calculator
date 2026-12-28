import type { TimelineGanttMarker } from './TimelineGanttViewport'

// Chromium and WebView2 position the DOM marker on a 1/64 CSS-pixel
// layout grid before applying its half-width translation.
const units = 64
const top = 4
const bleed = 6 // Includes the shadow, which is outside the pointer target.

function createTile(marker: TimelineGanttMarker, font: string, foreground: string, scale: number, lineHeight: number) {
  const image = document.createElement('canvas')
  const ctx = image.getContext('2d')
  if (!ctx) return null
  ctx.font = font
  const text = ctx.measureText(marker.icon)
  const width = text.width + 10
  const glyphHeight = text.fontBoundingBoxAscent + text.fontBoundingBoxDescent
  const height = (lineHeight || glyphHeight) + 4
  if (!Number.isFinite(glyphHeight)) return null
  const radius = Math.min(10, width / 2, height / 2)
  image.width = Math.ceil((width + bleed * 2) * scale)
  image.height = Math.ceil((height + bleed * 2) * scale)
  ctx.scale(scale, scale)
  ctx.fillStyle = marker.color
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'
  ctx.shadowOffsetY = scale
  ctx.shadowBlur = 3 * scale
  ctx.roundRect(bleed, bleed, width, height, radius)
  ctx.fill()
  ctx.shadowColor = 'transparent'
  ctx.font = font
  ctx.fillStyle = foreground
  ctx.fillText(marker.icon, bleed + 5, bleed + (height - glyphHeight) / 2 + text.fontBoundingBoxAscent)
  return { image, width, height, radius }
}

type Tile = NonNullable<ReturnType<typeof createTile>>

/** One cached bitmap per icon/color pair. Paint in source order, including exact overlaps. */
export function createMarkerPainter(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')
  if (!ctx?.roundRect) return null
  const style = getComputedStyle(canvas)
  const font = style.font || `10px ${style.fontFamily}`
  const foreground = style.color
  const lineHeight = parseFloat(style.lineHeight)
  const cache = new Map<string, Tile>()
  const targets: { marker: TimelineGanttMarker; tile: Tile; left: number }[] = []
  let scale = 0

  const draw = (markers: readonly TimelineGanttMarker[], start: number, duration: number, size: DOMRectReadOnly) => {
    const ratio = window.devicePixelRatio || 1
    if (scale !== ratio) {
      cache.clear()
      targets.length = 0
      scale = ratio
    }
    const width = Math.round(size.width * scale)
    const height = Math.round(size.height * scale)
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    ctx.clearRect(0, 0, width, height)
    const step = size.width / duration
    const y = Math.round((top - bleed) * scale)
    for (let i = 0; i < markers.length; ++i) {
      const marker = markers[i]!
      let target = targets[i]
      if (target?.marker !== marker) {
        const key = marker.color + '\0' + marker.icon
        const tile = cache.get(key) ?? createTile(marker, font, foreground, scale, lineHeight)
        if (!tile) return false
        cache.set(key, tile)
        target = targets[i] = { marker, tile, left: 0 }
      }
      const anchor = Math.floor((marker.event.time - start) * step * units)
      target.left = (anchor - Math.ceil(target.tile.width / 2 * units)) / units
      ctx.drawImage(target.tile.image, Math.round((target.left - bleed) * scale), y)
    }
    targets.length = markers.length
    return true
  }

  function hit(x: number, y: number) {
    if (y + 1 <= top) return
    for (let i = targets.length - 1; i >= 0; --i) {
      const { marker, tile: { width, height, radius }, left } = targets[i]!
      // A CSS pixel may touch two adjacent fractional boxes. Preserve the
      // original hit order and use the unsnapped bounds, not the bitmap origin.
      if (x + 1 <= left || x >= left + width || y >= top + height) continue
      // Rounded corners can expose a marker underneath, or the draggable ruler.
      const dx = Math.max(0, radius - Math.min(x + 1 - left, left + width - x))
      const dy = Math.max(0, radius - Math.min(y + 1 - top, top + height - y))
      if (dx * dx + dy * dy <= radius * radius) return marker
    }
  }
  return { draw, hit }
}
