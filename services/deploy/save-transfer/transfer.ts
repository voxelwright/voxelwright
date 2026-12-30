const key = 'voxelwright.save'

// Copy the versioned envelope as written. The game validates individual records when it opens the save.
function isSave(raw: string | null): raw is string {
  try {
    // No save is null, which JSON.parse reads as null: not a save either.
    const data = JSON.parse(raw as string)
    return Boolean(data && Number.isSafeInteger(data.v) && data.v > 0 &&
      data.records && typeof data.records === 'object' && !Array.isArray(data.records))
  } catch {
    return false
  }
}

export function importSave(storage: Storage, raw: string) {
  if (!isSave(raw)) return 'Choose a Voxelwright save file.'
  if (storage.getItem(key) !== null) return 'This browser already has a save here. It was kept.'
  storage.setItem(key, raw)
  return 'Save imported. You can return to the game.'
}

if (typeof document !== 'undefined') {
  // The page that loads this script has each element asked for here.
  const status = document.querySelector('[role="status"]')!
  if (['voxelwright.world', 'www.voxelwright.world'].includes(location.hostname)) {
    document.querySelector<HTMLElement>('#export')!.hidden = false
    document.querySelector('button')!.addEventListener('click', () => {
      try {
        const raw = localStorage.getItem(key)
        if (!isSave(raw)) {
          status.textContent = 'There is no readable Voxelwright save in this browser.'
          return
        }
        const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }))
        const link = document.createElement('a')
        link.href = url
        link.download = 'voxelwright-save.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        status.textContent = 'Save downloaded.'
      } catch {
        status.textContent = 'This browser could not read its save.'
      }
    })
  } else if (location.hostname === 'voxels.world') {
    document.querySelector<HTMLElement>('#import')!.hidden = false
    const input = document.querySelector('input')!
    input.addEventListener('change', async () => {
      if (!input.files![0]) return
      try {
        status.textContent = importSave(localStorage, await input.files![0].text())
      } catch {
        status.textContent = 'This browser could not import the save.'
      } finally {
        input.value = ''
      }
    })
  }
}
