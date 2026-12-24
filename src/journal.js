// What only the hub knows: marks set by hand, actions the app has since overwritten, and replies
// being sent. Each has its own file.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export async function createJournal(folder) {
  const [marks, actions, jobs] = await Promise.all(['marks', 'actions', 'jobs'].map((name) => openList(path.join(folder, `${name}.json`))))
  return {
    folder,
    marks: marks.items,
    actions: actions.items,
    jobs: jobs.items,
    addMarks: (...added) => marks.add(...added),
    addAction(action) {
      if (actions.items.some((other) => other.id === action.id)) return
      return actions.add(action)
    },
    // One reply per session is enough to show; an older one is over.
    putJob(job) {
      const index = jobs.items.findIndex((other) => other.sessionId === job.sessionId)
      if (index >= 0) jobs.items.splice(index, 1)
      return jobs.add(job)
    },
    saveJobs: () => jobs.save()
  }
}

async function openList(file) {
  let items = []
  try {
    items = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`)
  }
  let saving = Promise.resolve()
  function save() {
    saving = saving.catch(() => {}).then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(`${file}.tmp`, JSON.stringify(items, null, 2))
      await rename(`${file}.tmp`, file)
    })
    return saving
  }
  return {
    items,
    save,
    add(...added) {
      items.push(...added)
      return save()
    }
  }
}
