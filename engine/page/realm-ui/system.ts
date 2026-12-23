// Saved game and connections. Reporting and graphics changes share the panel’s busy indicator.
import { linkWithFinish } from "../../kit/src/core/hardware-theme.js"
import type { RealmPage } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function bindSystem(
  { root, panel, $ }: RealmDom,
  page: Pick<RealmPage, 'saved' | 'servers' | 'invite' | 'ai' | 'radio' | 'report' | 'driveControls' | 'install' | 'graphics' | 'say'>,
  coarse: MediaQueryList, folded: (on: boolean) => void,
) {
  if (page.saved) {
    const saved = page.saved, said = $<HTMLOutputElement>('.saved-said')
    $<HTMLButtonElement>('.saved .forget').addEventListener('click', () => { saved.forget(); said.value = 'Forgotten. Nothing more is saved until your next visit.' })
    $<HTMLButtonElement>('.saved .replay').addEventListener('click', () => { said.value = 'Starting the intro…'; saved.playIntro() })
  }

  const closeAndRun = (fn?: () => void) => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    fn?.()
  }
  root.querySelector('button.esc-servers')?.addEventListener('click', () => closeAndRun(page.invite ?? page.servers))
  root.querySelector('button.ai')?.addEventListener('click', () => closeAndRun(page.ai))
  root.querySelector('button.radio')?.addEventListener('click', () => closeAndRun(page.radio))
  const reportBtns = [...root.querySelectorAll<HTMLButtonElement>('button.report')]
  let reportBusy = false
  reportBtns.forEach((btn) => btn.addEventListener('click', () => {
    if (reportBusy || !page.report) return
    reportBusy = true
    for (const b of reportBtns) b.disabled = true
    showApplying(true, 'Opening bug reporter…')
    Promise.resolve()
      .then(() => page.report?.())
      .then((ok) => {
        if (ok === false) {
          showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
          applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
          return
        }
        showApplying(false)
        if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
      }, () => {
        showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
        applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
      })
      .finally(() => {
        reportBusy = false
        for (const b of reportBtns) b.disabled = false
      })
  }))
  // The blog is another site, with a storage of its own: the finish goes along on the link, as it is when pressed.
  const blog = root.querySelector<HTMLAnchorElement>('a.blog')
  for (const press of ['click', 'auxclick']) blog?.addEventListener(press, () => { blog.href = linkWithFinish(blog.href) })
  root.querySelector('button.controls')?.addEventListener('click', () => closeAndRun(page.driveControls))
  const installBtn = root.querySelector<HTMLButtonElement>('button.install')
  if (installBtn && page.install) {
    const syncInstall = () => {
      const show = !!page.install?.available()
      if (installBtn.hidden !== !show) {
        installBtn.hidden = !show
      }
    }
    syncInstall()
    page.install.subscribe(syncInstall)
    installBtn.addEventListener('click', () => closeAndRun(() => void page.install?.prompt()))
  }

  const applyingBar = $<HTMLElement>('.esc-applying')
  const applyingText = $<HTMLElement>('.esc-applying-text')
  let applyingFallbackTimer: ReturnType<typeof setTimeout> | undefined
  const showApplying = (on: boolean, text = 'Applying settings, please wait…') => {
    if (applyingFallbackTimer !== undefined) { clearTimeout(applyingFallbackTimer); applyingFallbackTimer = undefined }
    applyingText.textContent = text
    applyingBar.hidden = !on
    if (on) panel.setAttribute('aria-busy', 'true')
    else panel.removeAttribute('aria-busy')
  }
  const hasApplyingFeed = typeof page.graphics?.onApplying === 'function'
  if (hasApplyingFeed) {
    if (page.graphics?.applying) showApplying(true)
    page.graphics!.onApplying!((busy) => showApplying(busy))
  }
  const runApplying = (fn: () => void, text?: string) => {
    showApplying(true, text)
    fn()
    if (hasApplyingFeed) {
      if (!page.graphics?.applying) showApplying(false)
    } else {
      // Standalone harnesses without a GPU pipeline warmup clear on the next paint.
      applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (applyingFallbackTimer !== undefined) clearTimeout(applyingFallbackTimer)
          applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
        })
      }
    }
  }

  root.querySelector('.say')?.addEventListener('click', () => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    page.say?.()
  })
  return runApplying
}
