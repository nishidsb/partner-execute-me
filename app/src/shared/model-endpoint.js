'use strict'

// A model URL is local only when its host is an explicit loopback/listen-all
// address. Hostname matching is intentionally conservative: a remote API
// must remain usable during game mode, while local inference must yield.
function isLocalModelEndpoint (baseUrl) {
  try {
    const u = new URL(String(baseUrl || ''))
    if (!/^https?:$/.test(u.protocol)) return false
    const host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    return host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '::' ||
      /^127(?:\.\d{1,3}){0,3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)
  } catch { return false }
}

function isCloudModelEndpoint (baseUrl) {
  return /^https?:$/.test((() => { try { return new URL(String(baseUrl || '')).protocol } catch { return '' } })()) &&
    !isLocalModelEndpoint(baseUrl)
}

module.exports = { isLocalModelEndpoint, isCloudModelEndpoint }
