import { useLayoutEffect, useRef, type RefObject } from 'react'

const EASE = 'cubic-bezier(.16, 1, .3, 1)'
const REDUCED = '(prefers-reduced-motion: reduce)'

type LeavingRow = { key: string; top: number; el: HTMLElement }

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCED).matches
}

export function useReflow(ref: RefObject<HTMLElement | null>, index: number, queue: unknown): void {
  const tops = useRef(new Map<string, number>())
  const first = useRef(true)
  const leaving = useRef<LeavingRow[]>([])

  useLayoutEffect(() => {
    const list = ref.current
    if (!list) return
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-lj-key]'))
    const next = new Map<string, number>()
    for (const row of rows) next.set(row.dataset.ljKey ?? '', row.offsetTop)
    const animate = !first.current && !reducedMotion()
    const canPlay = typeof rows[0]?.animate === 'function'
    if (animate) {
      for (const row of rows) {
        const before = tops.current.get(row.dataset.ljKey ?? '')
        if (before === undefined) {
          if (canPlay) {
            row.animate(
              [
                { opacity: 0, transform: 'translateY(8px)' },
                { opacity: 1, transform: 'translateY(0)' },
              ],
              { duration: 200, easing: EASE },
            )
          }
        } else if (before !== row.offsetTop && canPlay) {
          row.animate(
            [{ transform: `translateY(${before - row.offsetTop}px)` }, { transform: 'translateY(0)' }],
            { duration: 280, easing: EASE },
          )
        }
      }
      const layer = list.querySelector<HTMLElement>('.lj-mini-ghosts')
      const last = rows[rows.length - 1]
      if (layer && last) {
        layer.style.height = `${last.offsetTop + last.offsetHeight}px`
        for (const row of leaving.current) {
          if (next.has(row.key)) continue
          row.el.classList.add('lj-mini-ghost')
          row.el.style.top = `${row.top}px`
          layer.appendChild(row.el)
          row.el.addEventListener('animationend', () => row.el.remove(), { once: true })
          setTimeout(() => row.el.remove(), 400)
        }
      }
    }
    first.current = false
    tops.current = next

    return () => {
      leaving.current = reducedMotion()
        ? []
        : rows.map((row) => {
            const el = row.cloneNode(true) as HTMLElement
            el.removeAttribute('data-lj-key')
            return { key: row.dataset.ljKey ?? '', top: row.offsetTop, el }
          })
    }
  }, [ref, index, queue])
}

export function useHeightChange(ref: RefObject<HTMLElement | null>, live: boolean): void {
  const last = useRef({ live, height: 0 })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const to = el.getBoundingClientRect().height
    const before = last.current
    last.current = { live, height: to }
    if (!live || before.live || !before.height || reducedMotion() || typeof el.animate !== 'function') return
    el.animate([{ height: `${before.height}px` }, { height: `${to}px` }], { duration: 280, easing: EASE })
  })
}
