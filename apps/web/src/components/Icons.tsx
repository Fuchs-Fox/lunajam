import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement>

const base: IconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'square',
  strokeLinejoin: 'miter',
  'aria-hidden': true,
}

export function IconPlay(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <polygon points="4,2.5 13,8 4,13.5" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconPause(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="3.5" y="2.5" width="3" height="11" fill="currentColor" stroke="none" />
      <rect x="9.5" y="2.5" width="3" height="11" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconPrev(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <line x1="3.5" y1="3" x2="3.5" y2="13" />
      <polygon points="12.5,3 6,8 12.5,13" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconNext(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <polygon points="3.5,3 10,8 3.5,13" fill="currentColor" stroke="none" />
      <line x1="12.5" y1="3" x2="12.5" y2="13" />
    </svg>
  )
}

export function IconCopy(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" />
      <path d="M10.5 3H3v7.5" />
    </svg>
  )
}

export function IconCheck(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <polyline points="3,8.5 6.5,12 13,4.5" />
    </svg>
  )
}

export function IconQr(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" />
      <rect x="9" y="2.5" width="4.5" height="4.5" />
      <rect x="2.5" y="9" width="4.5" height="4.5" />
      <path d="M9.5 9.5h1.5v1.5H9.5zM12 12h1.5v1.5H12zM9.5 12.5h1v1h-1zM12 9.5h1.5" />
    </svg>
  )
}

export function IconClose(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
      <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
    </svg>
  )
}

export function IconDesktop(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <rect x="2" y="2.5" width="12" height="8.5" />
      <line x1="5" y1="13.5" x2="11" y2="13.5" />
      <line x1="8" y1="11" x2="8" y2="13.5" />
    </svg>
  )
}

export function IconDiscPlaceholder(props: IconProps) {
  return (
    <svg viewBox="0 0 64 64" width="48" height="48" fill="none" aria-hidden="true" {...props}>
      <circle cx="32" cy="32" r="26" stroke="rgba(255,255,255,0.16)" strokeWidth="1.5" />
      <circle cx="32" cy="32" r="15" stroke="rgba(255,90,38,0.45)" strokeWidth="1.5" />
      <circle cx="32" cy="32" r="4" fill="#ff5a26" />
    </svg>
  )
}

export function IconTrash(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <line x1="3" y1="4" x2="13" y2="4" />
      <path d="M5 4V2.5h6V4" />
      <path d="M4.5 4l.7 9.5h5.6l.7-9.5" />
    </svg>
  )
}
