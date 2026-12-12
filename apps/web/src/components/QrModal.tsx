import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { IconClose } from './Icons.js'

interface QrModalProps {
  open: boolean
  codeLabel: string
  inviteUrl: string
  onClose: () => void
}

export function QrModal({ open, codeLabel, inviteUrl, onClose }: QrModalProps) {
  const [dataUrl, setDataUrl] = useState<string>('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void QRCode.toDataURL(inviteUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#0c0d10', light: '#ffffff' },
    }).then((url) => {
      if (!cancelled) setDataUrl(url)
    })
    return () => {
      cancelled = true
    }
  }, [open, inviteUrl])

  useEffect(() => {
    if (!open) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="ej-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Session QR Invite"
      onClick={onClose}
    >
      <div className="ej-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ej-panel-header">
          <h2 className="ej-panel-title">QR Invite : {codeLabel}</h2>
          <button
            type="button"
            className="ej-btn ej-btn-icon"
            onClick={onClose}
            aria-label="Close QR dialog"
          >
            <IconClose />
          </button>
        </div>

        <div className="ej-qr-frame">
          {dataUrl ? <img src={dataUrl} alt={`QR code for ${codeLabel}`} width={192} height={192} /> : null}
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-muted)', wordBreak: 'break-all' }}>
          {inviteUrl}
        </p>
      </div>
    </div>
  )
}
