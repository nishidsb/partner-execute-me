'use strict'
/* Independent static bounded furniture window (bounded overlay mode).
 * Renders only the furniture layout in window-local coordinates; the main
 * process owns the window geometry and Z-order below the role window. */
;(function () {
  let data = null
  let sig = ''
  const box = document.getElementById('petFurniture')

  function winBounds () {
    const wb = window.__overlayWinBounds
    if (wb && Number.isFinite(wb.x) && Number.isFinite(wb.y)) return wb
    return { x: window.screenX || 0, y: window.screenY || 0, width: window.innerWidth || 1, height: window.innerHeight || 1 }
  }

  function render () {
    if (!box) return
    if (!data || !Array.isArray(data.items) || !data.items.length) {
      sig = ''
      box.hidden = true
      box.innerHTML = ''
      return
    }
    const wb = winBounds()
    const nextSig = JSON.stringify({ data, wx: wb.x, wy: wb.y, ww: wb.width, wh: wb.height })
    if (nextSig === sig && !box.hidden) return
    sig = nextSig
    box.innerHTML = data.items.map((it) => {
      const kind = it.kind || 'sofa'
      const left = Math.round(it.x - wb.x)
      const top = Math.round(it.y - wb.y)
      const w = Math.round(it.w)
      const h = Math.round(it.h)
      return '<div class="furn" data-kind="' + kind + '" style="left:' + left + 'px;top:' + top + 'px;width:' + w + 'px;height:' + h + 'px"></div>'
    }).join('')
    box.hidden = false
    for (const el of box.querySelectorAll('.furn')) {
      const kind = el.getAttribute('data-kind')
      if (kind && window.furn3dMount) { try { window.furn3dMount(el, kind) } catch (e) { console.warn('[furn3d] mount 异常', e) } }
    }
  }

  if (window.aura && typeof window.aura.onBounds === 'function') {
    window.aura.onBounds((b) => {
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
        window.__overlayWinBounds = b
        render()
      }
    })
  }
  if (window.aura && typeof window.aura.onPetFurniture === 'function') {
    window.aura.onPetFurniture((d) => { data = d; render() })
  }
  window.addEventListener('resize', render)
  render()
})()
