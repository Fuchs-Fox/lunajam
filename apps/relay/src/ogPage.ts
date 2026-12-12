import { formatCode, type RoomSummary } from '@everything-jam/protocol'

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildOgMetaTags(summary: RoomSummary | null, publicUrl: string, token: string): string {
  const codeText = summary ? formatCode(summary.code) : token
  const title = summary
    ? `${summary.hostName} on Everything-Jam (${codeText})`
    : `Everything-Jam Session (${codeText})`
  const description = summary?.trackTitle
    ? `Listening to ${summary.trackTitle} by ${summary.trackArtist ?? 'Unknown Artist'} (${summary.participantCount} in session)`
    : 'Cross-platform synchronized music room on jam.sn0w13.de'
  const canonical = `${publicUrl.replace(/\/+$/, '')}/join/${encodeURIComponent(token)}`

  const lines = [
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Everything-Jam">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
  ]
  if (summary?.coverUrl) {
    lines.push(`<meta property="og:image" content="${escapeHtml(summary.coverUrl)}">`)
  }
  lines.push(`<meta name="twitter:card" content="${summary?.coverUrl ? 'summary_large_image' : 'summary'}">`)
  return lines.join('\n')
}

export function injectOgIntoSpaHtml(
  spaHtml: string,
  summary: RoomSummary | null,
  publicUrl: string,
  token: string,
): string {
  const tags = buildOgMetaTags(summary, publicUrl, token)
  const headCloseIdx = spaHtml.toLowerCase().indexOf('</head>')
  if (headCloseIdx === -1) return spaHtml
  return `${spaHtml.slice(0, headCloseIdx)}${tags}\n${spaHtml.slice(headCloseIdx)}`
}

export function renderFallbackJoinHtml(
  summary: RoomSummary | null,
  publicUrl: string,
  token: string,
): string {
  const codeLabel = escapeHtml(summary ? formatCode(summary.code) : token)
  const hostName = escapeHtml(summary?.hostName ?? 'Everything-Jam')
  const trackLine = summary?.trackTitle
    ? `${escapeHtml(summary.trackTitle)} · ${escapeHtml(summary.trackArtist ?? '')}`
    : 'Session ready on Everything-Jam'
  const og = buildOgMetaTags(summary, publicUrl, token)

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Everything-Jam: ${codeLabel}</title>
${og}
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0c0d10;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif}
.card{width:100%;max-width:440px;padding:24px;border-radius:12px;background:#181b22;border:1px solid rgba(255,255,255,0.09)}
h1{margin:0 0 8px;font-size:18px;font-weight:600}
p{margin:0 0 12px;font-size:14px;color:#9ca3af;line-height:1.5}
.code{display:inline-block;padding:8px 14px;border-radius:8px;background:#12141a;border:1px solid rgba(255,255,255,0.1);font-family:ui-monospace,monospace;font-size:18px;color:#ff5a26;letter-spacing:0.08em}
</style>
</head>
<body>
<main class="card">
<h1>${hostName}</h1>
<p>${trackLine}</p>
<div class="code">${codeLabel}</div>
</main>
</body>
</html>`
}
