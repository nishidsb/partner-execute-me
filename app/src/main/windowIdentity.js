'use strict'
const SYSTEM = /^(explorer|dwm|sihost|startmenuexperiencehost|shellexperiencehost|searchhost|searchapp|textinputhost|applicationframehost|lockapp|logonui|taskmgr|systemsettings)$/i
const SHELL_CLASS = /^(Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|Windows\.UI\.Core\.CoreWindow)$/i
const MEDIA = /^(chrome|msedge|firefox|qqbrowser|360se|360chrome|brave|opera|vivaldi|potplayer|minimp4|vlc|mpv|wmplayer|powerpnt|wpp|qq|wechat|code|obs64)$/i
const GAMES = ['ffxiv_dx11','ffxiv','starrail','yuanshen','genshinimpact','zenlesszonezero','honkaistarrail','sekiro','eldenring','minecraft']
function nameOf (s) { return String(s || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase().trim() }
function classify ({ pname, name, cls, own, knownGames = [] } = {}) {
  const n = nameOf(pname || name)
  if (!n) return 'unknown'
  if (own || /^(?:ryza|world\.execute|partner\.execute|electron)/i.test(n)) return 'own'
  if (SYSTEM.test(n) || SHELL_CLASS.test(String(cls || ''))) return 'system'
  if (MEDIA.test(n)) return 'media'
  if (GAMES.concat(knownGames).map(nameOf).includes(n)) return 'game'
  return 'unknown'
}
module.exports = { classify, nameOf, SYSTEM, SHELL_CLASS, GAMES }
