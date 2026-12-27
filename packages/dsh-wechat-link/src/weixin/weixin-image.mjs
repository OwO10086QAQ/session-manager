// Minimal local replacement for dsh-im's image-prompt.fetchImageBuffer.
// The WeChat API file is copied from @xmanrui/dsh-im (MIT) and only needs this for image downloads.
export async function fetchImageBuffer(url, { fetchImpl = fetch, headers, signal, maxBytes = 5 * 1024 * 1024, timeoutMs = 15000 } = {}) {
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new Error('image URL must use HTTPS')
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetchImpl(target, { method: 'GET', headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'manual' })
  if (!response?.ok) throw new Error('image download failed: HTTP ' + String(response?.status ?? 'unknown'))
  const buf = Buffer.from(await response.arrayBuffer())
  if (buf.length > maxBytes) throw new Error('image too large')
  return buf
}
