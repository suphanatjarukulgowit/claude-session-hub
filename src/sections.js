// Which section of the app's sidebar each session is in. The file holds the app's settings, keys of
// connected tools among them, so only the sections are kept.
export function readSections(settings) {
  const prefs = settings?.preferences?.epitaxyPrefs ?? {}
  const sections = new Map()
  const sectionOf = new Map()
  // One entry per account; its sections in the order of the sidebar, which older settings lack.
  for (const [account, { groups = [], assignments = {} }] of Object.entries(prefs['dframe-group-scopes'] ?? {})) {
    const placed = prefs['dframe-code-sections']?.[account]?.sections?.filter(({ kind }) => kind === 'manual') ?? []
    for (const { id, name, order } of [...groups, ...placed]) sections.set(id, { id, name, order: order ?? sections.get(id)?.order ?? sections.size })
    for (const [key, id] of Object.entries(assignments)) sectionOf.set(key.replace(/^code:/, ''), id)
  }
  return (sessionId) => sections.get(sectionOf.get(sessionId)) ?? null
}
