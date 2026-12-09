'use strict'
// Ephemeral coarse visibility check; no OCR, paths, titles or persisted pixels.
function quality (bitmap) {
  if (!bitmap?.length) return null
  let n = 0, sum = 0, sum2 = 0, dark = 0
  const stride = Math.max(1, Math.floor(bitmap.length / 4 / 4096)) * 4
  for (let i = 0; i + 2 < bitmap.length; i += stride) {
    const gray = 0.114 * bitmap[i] + 0.587 * bitmap[i + 1] + 0.299 * bitmap[i + 2]
    n++; sum += gray; sum2 += gray * gray; if (gray < 12) dark++
  }
  return { grayStd: Math.sqrt(Math.max(0, sum2 / n - (sum / n) ** 2)), darkFraction: dark / n, samples: n }
}
module.exports = { quality }
