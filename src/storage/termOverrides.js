// A teacher-typed Term score that bypasses the computed average (scoring.js's
// scoreTermGroup) for one student, until explicitly cleared. Keyed by the
// Term's own stable id, not its score assignment's id, because the assignment
// may not exist yet (it's created on first push — see ScoringPanel.jsx).
// One synced key per course, `termOverrides/<courseId>`:
//   { [termId]: { [studentId]: number } }
// Synced to the teacher's own Canvas custom data (storage/sync.js), like
// rollups and labGrading — no student names, just Canvas ids and numbers.

import { kvGet, kvSet } from './kv.js'

const key = courseId => `termOverrides/${courseId}`

export async function getTermOverrides(courseId) {
  return (await kvGet(key(courseId))) ?? {}
}

export async function setTermOverride(courseId, termId, studentId, value) {
  const all = await getTermOverrides(courseId)
  const next = { ...all, [termId]: { ...(all[termId] ?? {}), [studentId]: value } }
  await kvSet(key(courseId), next)
  return next
}

export async function clearTermOverride(courseId, termId, studentId) {
  const all = await getTermOverrides(courseId)
  if (!all[termId] || !Object.hasOwn(all[termId], studentId)) return all
  const term = { ...all[termId] }
  delete term[studentId]
  const next = { ...all, [termId]: term }
  await kvSet(key(courseId), next)
  return next
}
