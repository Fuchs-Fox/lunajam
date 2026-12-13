let layer: HTMLDivElement | null = null
let label: HTMLDivElement | null = null
let anchor: HTMLElement | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let watch: (() => void) | null = null
let keep: ReturnType<typeof setInterval> | null = null

function leftAnchor(ev: MouseEvent): void {
  if (!anchor?.contains(ev.target as Node | null)) hideTip()
}

function focusMoved(ev: FocusEvent): void {
  if (ev.target !== anchor) hideTip()
}

export function hideTip(): void {
  if (timer !== null) clearTimeout(timer)
  if (keep !== null) clearInterval(keep)
  timer = null
  keep = null
  watch?.()
  watch = null
  anchor = null
  label?.remove()
  label = null
}

function place(target: HTMLElement): void {
  if (!label) return
  const rect = target.getBoundingClientRect()
  const left = Math.min(
    Math.max(8, rect.left + (rect.width - label.offsetWidth) / 2),
    window.innerWidth - label.offsetWidth - 8,
  )
  let top = rect.top - label.offsetHeight - 6
  if (top < 8) top = rect.bottom + 6
  label.style.left = `${Math.round(left)}px`
  label.style.top = `${Math.round(top)}px`
}

function open(target: HTMLElement, text: string): void {
  if (!layer?.isConnected) {
    layer = document.body.appendChild(document.createElement('div'))
    layer.className = 'lj-root lj-tip-layer'
  }
  label = document.createElement('div')
  label.className = 'lj-tip'
  label.setAttribute('role', 'tooltip')
  label.textContent = text
  layer.appendChild(label)
  place(target)
  label.classList.add('is-open')

  document.addEventListener('mousemove', leftAnchor, true)
  document.addEventListener('mousedown', hideTip, true)
  document.addEventListener('scroll', hideTip, true)
  document.addEventListener('focusin', focusMoved, true)
  window.addEventListener('resize', hideTip)
  window.addEventListener('blur', hideTip)
  watch = () => {
    document.removeEventListener('mousemove', leftAnchor, true)
    document.removeEventListener('mousedown', hideTip, true)
    document.removeEventListener('scroll', hideTip, true)
    document.removeEventListener('focusin', focusMoved, true)
    window.removeEventListener('resize', hideTip)
    window.removeEventListener('blur', hideTip)
  }
  keep = setInterval(() => {
    if (!anchor?.isConnected) hideTip()
  }, 250)
}

export function showTip(target: HTMLElement, text: string, delay = 350): void {
  if (anchor === target && label) return
  hideTip()
  anchor = target
  timer = setTimeout(() => {
    timer = null
    if (anchor?.isConnected) open(target, text)
  }, delay)
}
