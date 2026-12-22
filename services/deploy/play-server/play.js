// The one link friends keep (#2353). A lobby's id changes whenever the server or the master restarts, so this page
// asks the master for the server there is now and hands it to the game as the Servers panel does: a ticket in this
// tab's session storage (games/voxels-world/places/sf/main/boot.ts reads `village.join`). The id is in the address too, so a
// reload of the game joins again. No password passes through here: the game asks for it, and sends it to the server only.
const MASTER = location.origin
const $ = (id) => document.getElementById(id)
const name = $('name'), state = $('state'), who = $('who'), button = document.querySelector('button')
let lobby = null

try { who.value = localStorage.getItem('play.name') ?? '' } catch { /* nothing kept */ }

async function look() {
  try {
    const [list, page] = await Promise.all(['/lobbies', '/current.json'].map((path) => fetch(path, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))))
    lobby = list.lobbies.find((l) => l.pin === page.release) ?? null
  } catch { lobby = null }
  const full = !!lobby && lobby.players >= lobby.most
  name.textContent = lobby ? lobby.name : 'The server is not up right now'
  state.textContent = !lobby ? 'It may be restarting. This page keeps looking for it.' : full ? `All ${lobby.most} places are taken.` : lobby.players ? `${lobby.players} of ${lobby.most} playing now.` : 'Nobody is playing yet. You would be the first.'
  button.disabled = !lobby || full
}

$('join').addEventListener('submit', (e) => {
  e.preventDefault()
  const called = who.value.trim()
  if (!lobby || !called) return
  try { localStorage.setItem('play.name', called) } catch { /* not kept */ }
  try { sessionStorage.setItem('village.join', JSON.stringify({ master: MASTER, lobby: lobby.id, name: called, label: lobby.name, at: Date.now() })) } catch { /* the address joins too */ }
  location.assign(`/?${new URLSearchParams({ lobbies: '1', master: MASTER, lobby: lobby.id, name: called })}`)
})

await look()
setInterval(() => { if (!document.hidden) void look() }, 10_000)
