// The hosted Audio Studio's page: the workbench's index.html with its three asset links pointed at the content-hashed
// files assemble-audio.mjs writes. A link it cannot find is an error: a release that kept it would load nothing.
export function rewriteAudioIndex(html, { kitCss, styles, app }) {
  for (const [from, to] of [
    ['href="./kit/voxelmorphism.css"', `href="./kit/${kitCss}"`],
    ['href="./styles.css"', `href="./assets/${styles}"`],
    ['src="./app.js"', `src="./assets/${app}"`],
  ]) {
    if (!html.includes(from)) throw new Error(`assemble-audio: the workbench's index.html has no ${from}`)
    html = html.replace(from, to)
  }
  return html
}
