'use strict'
const SYSTEM = /^(explorer|dwm|sihost|startmenuexperiencehost|shellexperiencehost|searchhost|searchapp|textinputhost|applicationframehost|lockapp|logonui|taskmgr|systemsettings)$/i
const SHELL_CLASS = /^(Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|Windows\.UI\.Core\.CoreWindow)$/i
const MEDIA = /^(chrome|msedge|firefox|qqbrowser|360se|360chrome|brave|opera|vivaldi|potplayer(?:mini)?(?:32|64)?|minimp4|vlc|mpv(?:net)?|wmplayer|mpc-hc(?:64)?|mpc-be(?:64)?|bilibili|microsoft\.media\.player|videoui|powerpnt|winword|excel|wps|wpp|outlook|soffice(?:\.bin)?|qq|wechat|code(?: - insiders)?|cursor|codex|windowsterminal|openconsole|powershell|pwsh|cmd|conhost|wezterm-gui|alacritty|rider64|clion64|webstorm64|goland64|obs64)$/i
const GAMES = ['ffxiv_dx11','ffxiv','starrail','yuanshen','genshinimpact','zenlesszonezero','honkaistarrail','sekiro','eldenring','minecraft']
function nameOf (s) { return String(s || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase().trim() }
function classify ({ pname, name, cls, own, knownGames = [] } = {}) {
  const n = nameOf(pname || name)
  if (own || /^(?:ryza|world\.execute|partner\.execute|electron)/i.test(n)) return 'own'
  if (SYSTEM.test(n) || SHELL_CLASS.test(String(cls || ''))) return 'system'
  if (!n) return 'unknown'
  if (MEDIA.test(n)) return 'media'
  if (GAMES.includes(n) || (typeof knownGames?.has === 'function' ? knownGames.has(n) : Array.isArray(knownGames) && knownGames.some(g => nameOf(g) === n))) return 'game'
  return 'unknown'
}
// Separate from gameAuto's visible mode debounce. Only consume the sampled window.
function gameNow (fg = {}, full, knownGames = []) {
  const n = nameOf(fg?.name || fg?.pname)
  const kind = classify({ ...fg, knownGames })
  if ((!n && !fg?.pid && !fg?.hwnd) || ['system', 'own', 'media'].includes(kind) || require('./gameAuto').NOT_GAME.test(n)) return false
  return kind === 'game' || full === true
}
module.exports = { classify, nameOf, SYSTEM, SHELL_CLASS, MEDIA, GAMES, gameNow }
