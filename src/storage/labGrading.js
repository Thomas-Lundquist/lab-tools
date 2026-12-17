// Per-lab, per-section flag state for the kitchen grading screen. This is the
// ONLY place grading state is persisted locally, and it stores FLAGS, not
// scores — so a later threshold change in kitchenScoring.js recomputes old labs
// instead of leaving stale numbers behind. It keeps only Canvas student IDs, no
// names, matching the repo's "no student data cached" posture (see CLAUDE.md).
//
// Two slots per lab/section so the reopen flow is unambiguous:
//   - `committed`: the flag set as of the last successful push to Canvas. This is
//     what a threshold change recomputes against, and what "discard" reverts to.
//   - `draft`:     unsaved working edits. Its presence IS "there is saved work";
//     that triggers the resume/discard prompt on reopen.
//
// Stored as one key per lab, `labGrading/<labId>`, because each lab is its own
// synced document in Canvas custom data (storage/sync.js) — a draft autosave
// re-sends one lab, not the whole year. Shape of each:
//   [sectionId] = {
//     committed:   { kitchens, students } | null,
//     committedAt: isoString | null,
//     draft:       { kitchens, students } | null,
//     updatedAt:   isoString | null,   // last draft edit (for the "from <time>" prompt)
//     lastCommit:  { at, record, prevCommitted, prevCommittedAt, prevPosted } | null,
//                  // what the most recent commit changed in Canvas, so it can be
//                  // reverted (pages/labs/commitRun.js). The record holds each
//                  // student's prior score/excused state by Canvas id — it syncs to
//                  // the teacher's own Canvas custom data, like the flags.
//     posted:      { [studentId]: { prof: { score, excused } } },
//                  // what Lab Tools last put on the professionalism assignment
//                  // for each student. A score in Canvas that differs was changed
//                  // there (a makeup), and the next commit holds it (commitPlan.js).
//   }
// A section object: { classComment,
//                     kitchens: { [kitchenNo]: { flagIds, exceeded, comment } },
//                     students: { [studentId]: { kitchen, flagIds, present, excused,
//                                               exceeded, comment, libraryComments,
//                                               pinnedScore, scoreOverride } } }
// pinnedScore (number | null): set by acceptCanvasScore when a student's score is
// adopted from Canvas instead of derived from flags — see deriveStudentScore and
// DECISIONS.md, 2026-11-13.
// scoreOverride (number | null): a teacher-typed score that bypasses flags,
// attendance, and pinnedScore entirely — set/cleared from the Lab tab's score
// badge. Unlike pinnedScore, it is never auto-cleared by a re-grading edit
// (toggling a flag, moving a kitchen, flipping present/excused/exceeded); it
// persists until the teacher explicitly clears it. See deriveStudentScore.

import { kvGet, kvSet, kvRemove } from './kv.js'
import { countKitchenSeverities, individualPenalty, FLAG_BY_ID } from '../config/labFlags.js'
import { kitchenScore, studentScore, ABSENT_SCORE } from '../pages/labs/kitchenScoring.js'

const LEGACY_KEY = 'labGrading'
const labKey = labId => `labGrading/${labId}`

export function emptySection() {
  return { kitchens: {}, students: {} }
}

export function emptyState() {
  return { committed: null, committedAt: null, draft: null, updatedAt: null }
}

// ---- persistence (thin localStorage read-modify-write, one lab at a time) ----

async function readLab(labId) {
  return (await kvGet(labKey(labId))) ?? {}
}

async function putState(labId, sectionId, state) {
  const lab = await readLab(labId)
  await kvSet(labKey(labId), { ...lab, [sectionId]: state })
  return state
}

// Before sync, every lab lived under one 'labGrading' key. Split it into
// per-lab keys once; the writes mark each lab for upload.
export async function migrateLegacyLabGrading() {
  const all = await kvGet(LEGACY_KEY)
  if (!all) return
  for (const [labId, sections] of Object.entries(all)) {
    await kvSet(labKey(labId), { ...sections, ...(await kvGet(labKey(labId))) })
  }
  await kvRemove(LEGACY_KEY)
}

// Every period's state for one lab: { [sectionId]: state }.
export async function getAllLabGrading(labId) {
  return readLab(labId)
}

export async function getLabGrading(labId, sectionId) {
  const lab = await readLab(labId)
  return lab[sectionId] ?? emptyState()
}

// Autosave the working edits as a draft. Leaves `committed` untouched.
export async function saveDraft(labId, sectionId, section) {
  const prev = await getLabGrading(labId, sectionId)
  return putState(labId, sectionId, { ...prev, draft: section, updatedAt: new Date().toISOString() })
}

// Record a push: the working section becomes the committed set. Normally the
// draft is cleared so the section reads as saved until the next edit; after a
// partly failed commit (`keepDraft`) the draft stays, so the period still shows
// unsaved work and the resume prompt offers a retry. `record` (from runCommit)
// is kept as lastCommit for Revert, with the previous committed set to go back to.
// `posted` holds the students whose Canvas state this commit confirmed; others
// (failed, or held because Canvas changed) keep what was posted before.
// `keepLastCommit`: nothing was sent (Canvas already matched), so the previous
// commit stays the one Revert undoes.
export async function commitLabGrading(labId, sectionId, section, { record = null, keepDraft = false, posted = {}, keepLastCommit = false } = {}) {
  const prev = await getLabGrading(labId, sectionId)
  const now = new Date().toISOString()
  return putState(labId, sectionId, {
    committed: section,
    committedAt: now,
    draft: keepDraft ? section : null,
    updatedAt: now,
    posted: { ...(prev.posted ?? {}), ...posted },
    lastCommit: keepLastCommit ? (prev.lastCommit ?? null)
      : record
        ? { at: now, record, prevCommitted: prev.committed ?? null, prevCommittedAt: prev.committedAt ?? null, prevPosted: prev.posted ?? {} }
        : null,
  })
}

// After Canvas has been put back (runRevert): the committed set goes back to what
// it was before that commit, and the reverted work comes back as a draft so the
// teacher can fix it and commit again. Revert is one step: lastCommit is cleared.
// Students the revert skipped (`skipped`) keep this commit's posted state, so
// their Canvas change is still recognized as one on the next commit.
export async function revertLabGrading(labId, sectionId, { skipped = new Set() } = {}) {
  const prev = await getLabGrading(labId, sectionId)
  const lc = prev.lastCommit
  if (!lc) return prev
  const posted = { ...(lc.prevPosted ?? {}) }
  for (const id of skipped) {
    if (prev.posted?.[id]) posted[id] = prev.posted[id]
  }
  return putState(labId, sectionId, {
    committed: lc.prevCommitted,
    committedAt: lc.prevCommittedAt,
    draft: prev.committed,
    updatedAt: new Date().toISOString(),
    posted,
    lastCommit: null,
  })
}

// Status of every period of a lab, for the checkmarks in the period picker:
// 'done' — committed and no unsaved edits since; 'draft' — unsaved edits; or absent.
export async function getPeriodStatuses(labId) {
  const lab = await readLab(labId)
  return Object.fromEntries(Object.entries(lab).map(([sectionId, st]) => [sectionId, periodStatus(st)]))
}

// A draft identical to the commit (an edit made and undone, a switch tapped
// back) isn't unsaved work, so it reads as committed.
export function periodStatus(state) {
  if (isUnsavedDraft(state)) return 'draft'
  if (state?.committed) return 'done'
  return null
}

// Drop the draft, keeping the last committed set (what "discard" does).
export async function discardDraft(labId, sectionId) {
  const prev = await getLabGrading(labId, sectionId)
  return putState(labId, sectionId, { ...prev, draft: null })
}

export async function clearLabGrading(labId, sectionId) {
  const lab = await readLab(labId)
  if (!lab[sectionId]) return
  const rest = { ...lab }
  delete rest[sectionId]
  await kvSet(labKey(labId), rest)
}

// Forget every period of a lab (the lab itself was deleted). Written as an
// empty document rather than removed: kvRemove is local-only, so sync would
// bring the old copy back down from Canvas.
export async function clearAllLabGrading(labId) {
  if (await kvGet(labKey(labId))) await kvSet(labKey(labId), {})
}

export async function hasUnsavedDraft(labId, sectionId) {
  return isUnsavedDraft(await getLabGrading(labId, sectionId))
}

// ---- pure logic (no storage; unit-tested) ----

// An unsaved draft is a draft that differs from what was last committed.
export function isUnsavedDraft(state) {
  return !!state?.draft && !sameSection(state.draft, state.committed)
}

// Whether two sections hold the same grading, ignoring defaults: a student
// stored as { present: true } and one stored as { present: true, flagIds: [],
// excused: false, comment: '' } are the same, and so is an empty kitchen.
export function sameSection(a, b) {
  if (!a || !b) return false
  const student = st => {
    const s = st ?? {}
    return JSON.stringify([s.kitchen ?? null, [...(s.flagIds ?? [])].sort(), s.present !== false, !!s.excused,
      !!s.exceeded, (s.comment ?? '').trim(), s.libraryComments ?? [], s.pinnedScore ?? null, s.scoreOverride ?? null])
  }
  if ((a.classComment ?? '').trim() !== (b.classComment ?? '').trim()) return false
  const kitchen = k => JSON.stringify([[...(k?.flagIds ?? [])].sort(), !!k?.exceeded, (k?.comment ?? '').trim()])
  const blankKitchen = kitchen(null)
  const ids = new Set([...Object.keys(a.students ?? {}), ...Object.keys(b.students ?? {})])
  for (const id of ids) if (student(a.students?.[id]) !== student(b.students?.[id])) return false
  const ks = new Set([...Object.keys(a.kitchens ?? {}), ...Object.keys(b.kitchens ?? {})])
  for (const k of ks) {
    const ka = kitchen(a.kitchens?.[k]); const kb = kitchen(b.kitchens?.[k])
    if (ka !== kb && !(ka === blankKitchen && kb === blankKitchen)) return false
  }
  return true
}

// The section the screen should show by default: the draft if one exists, else
// the last committed set, else an empty section.
export function activeSection(state) {
  return state?.draft ?? state?.committed ?? emptySection()
}

// One student's live score, derived from the stored flags. Absent short-circuits
// to ABSENT_SCORE and never runs through studentScore. `flagsById` is the current
// (teacher-editable) flag index, so a severity change recomputes old labs.
// `attendanceRequired` is a lab-level setting (a "Lab Cleaning" lab): an
// unexcused absence posts `mandatoryAttendanceScore` instead of 0, since this
// is the one lab where simply showing up is the whole grade. An excused
// absence is unaffected — still the neutral 0 shown here (the real Canvas
// "excused" write happens separately in commitPlan.js). `mandatoryAttendanceScore`
// is the course's configured score for this case (Course Settings; defaults
// to `minScore`, kept above 0 so a present student's worst case — or this
// absence score — is never mistaken for the absent 0 scoring.js's
// classifyLabs looks for).
export function deriveStudentScore(section, studentId, maxScore = 4, flagsById = FLAG_BY_ID, attendanceRequired = false, minScore = 1, mandatoryAttendanceScore = minScore) {
  const student = section?.students?.[studentId]
  if (!student) return null
  // A teacher-typed override wins over everything else — absence, pinnedScore,
  // flags — it means "post this number," full stop. Unlike pinnedScore it is
  // never cleared by a re-grading edit; only an explicit clearScoreOverride does.
  if (student.scoreOverride != null) return student.scoreOverride
  if (student.present === false) return (attendanceRequired && !student.excused) ? mandatoryAttendanceScore : ABSENT_SCORE
  // A pinned score (acceptCanvasScore) bypasses flag/kitchen derivation entirely —
  // but only while no flag has since been added, so a pin left stale by a
  // cross-device sync merge (DECISIONS.md, 2026-11-13) doesn't silently override
  // a flag the teacher is actively grading with.
  if (student.pinnedScore != null && (student.flagIds ?? []).length === 0) return student.pinnedScore
  const indivCount = (student.flagIds ?? []).length
  // A student marked "Exceeded" earns a true 4 = 100% regardless of their kitchen's
  // flags, as long as they carry no individual flags of their own (flags win).
  if (student.exceeded && indivCount === 0) return 4
  const kitchen = student.kitchen != null ? section?.kitchens?.[student.kitchen] : null
  const { minor, critical } = countKitchenSeverities(kitchen?.flagIds ?? [], flagsById)
  const tier = studentScore(kitchenScore(minor, critical), individualPenalty(student.flagIds ?? [], flagsById), minScore)
  // A clean result (tier 4) posts the top: the kitchen's "Exceeded" toggle upgrades
  // it to a true 4 (100%), otherwise it posts the configured max (default 4, e.g.
  // 3.6 for a softer A). Any flag that pulls the tier below 4 overrides the toggle
  // and posts that lower tier as-is. Absent (0) is handled above. See DECISIONS.md.
  if (tier === 4) return kitchen?.exceeded ? 4 : maxScore
  return tier
}

// Every student's live score, keyed by studentId. maxScore, the flag index,
// attendanceRequired, minScore, and mandatoryAttendanceScore flow through to
// deriveStudentScore.
export function deriveSectionScores(section, maxScore = 4, flagsById = FLAG_BY_ID, attendanceRequired = false, minScore = 1, mandatoryAttendanceScore = minScore) {
  const out = {}
  for (const studentId of Object.keys(section?.students ?? {})) {
    out[studentId] = deriveStudentScore(section, studentId, maxScore, flagsById, attendanceRequired, minScore, mandatoryAttendanceScore)
  }
  return out
}

// ---- pure transforms the grading screen applies to its working section ----
// Each returns a NEW section; none touch storage (the screen autosaves via
// saveDraft on a debounce).

function toggleId(list = [], id) {
  return list.includes(id) ? list.filter(x => x !== id) : [...list, id]
}

function withKitchen(section, kitchenNo, patch) {
  const prev = section.kitchens?.[kitchenNo] ?? { flagIds: [], exceeded: false }
  return { ...section, kitchens: { ...section.kitchens, [kitchenNo]: { ...prev, ...patch } } }
}

function withStudent(section, studentId, patch) {
  const prev = section.students?.[studentId] ?? { kitchen: null, flagIds: [], present: true }
  return { ...section, students: { ...section.students, [studentId]: { ...prev, ...patch } } }
}

export function toggleKitchenFlag(section, kitchenNo, flagId) {
  const prev = section.kitchens?.[kitchenNo] ?? { flagIds: [], exceeded: false }
  return withKitchen(section, kitchenNo, { flagIds: toggleId(prev.flagIds, flagId) })
}

export function setKitchenExceeded(section, kitchenNo, exceeded) {
  return withKitchen(section, kitchenNo, { exceeded })
}

// A comment for everyone in one kitchen, posted (labeled) to each present
// member's submission comment on commit — see commitPlan.js's buildComment.
export function setKitchenComment(section, kitchenNo, comment) {
  return withKitchen(section, kitchenNo, { comment })
}

// A comment for the whole period, posted (labeled) to every present student.
export function setClassComment(section, comment) {
  return { ...section, classComment: comment }
}

// Any of these count as the teacher actively re-grading a student, so a
// pinned score (acceptCanvasScore) must not keep silently overriding them.
export function toggleStudentFlag(section, studentId, flagId) {
  const prev = section.students?.[studentId] ?? { kitchen: null, flagIds: [], present: true }
  return withStudent(section, studentId, { flagIds: toggleId(prev.flagIds, flagId), pinnedScore: null })
}

export function setStudentKitchen(section, studentId, kitchenNo) {
  return withStudent(section, studentId, { kitchen: kitchenNo, pinnedScore: null })
}

export function setPresent(section, studentId, present) {
  return withStudent(section, studentId, { present, pinnedScore: null })
}

export function setStudentComment(section, studentId, comment) {
  return withStudent(section, studentId, { comment })
}

export function setStudentExceeded(section, studentId, exceeded) {
  return withStudent(section, studentId, { exceeded, pinnedScore: null })
}

// A teacher-typed score that bypasses flags, attendance, and pinnedScore
// (deriveStudentScore) until explicitly cleared — see the field note at the
// top of this file for why it does NOT clear on the re-grading transforms above.
export function setScoreOverride(section, studentId, value) {
  return withStudent(section, studentId, { scoreOverride: value })
}

export function clearScoreOverride(section, studentId) {
  return withStudent(section, studentId, { scoreOverride: null })
}

// Adopt Canvas's current submission state for a student as the authoritative
// local value, instead of deriving a score from flags. Used when the Lab tab's
// Canvas-mismatch badge is accepted — see DECISIONS.md, 2026-11-13, for why this
// never tries to reconstruct which flags would explain Canvas's number: many
// flag combinations collapse to the same tier, and many real hand-entered scores
// aren't reachable by any flag combination at all. `canvas` is the mismatch-
// relevant subset of a submission: { score, excused }.
export function acceptCanvasScore(section, studentId, canvas) {
  if (canvas.excused) {
    // Mirrors the same present:false + excused:true pair ScoringPanel/commitPlan
    // already use to mean "excused" elsewhere — excused alone would leave this
    // student on the present branch of canvasMismatch and the badge would never
    // clear (see KitchenScorePanel.jsx's acceptCanvas).
    return withStudent(section, studentId, { present: false, excused: true, exceeded: false, pinnedScore: null, scoreOverride: null })
  }
  if (canvas.score != null && Number(canvas.score) === 0) {
    // Canvas's own 0 already means absent in this system (ABSENT_SCORE) — no
    // pin needed, it's the same convention as every other absence.
    return withStudent(section, studentId, { present: false, excused: false, exceeded: false, pinnedScore: null, scoreOverride: null })
  }
  return withStudent(section, studentId, {
    present: true, excused: false, exceeded: false, flagIds: [], pinnedScore: Number(canvas.score), scoreOverride: null,
  })
}

// The teacher's own most recent Canvas submission comment, or null.
// commentItems is a submission's mapped comment list (api/submissions.js),
// which now carries each comment's authorId/createdAt.
export function pickTeacherComment(commentItems, teacherUserId) {
  if (!teacherUserId) return null
  const mine = (commentItems ?? []).filter(c => c.authorId === teacherUserId)
  if (!mine.length) return null
  return mine.reduce((latest, c) => (!latest || (c.createdAt ?? '') > (latest.createdAt ?? '') ? c : latest)).comment
}

// Toggle one reusable library comment on a student. Stored as a list of the
// comment bodies themselves (not ids), so a later edit to the course's library
// does not strip a comment already attached to graded work. buildComment folds
// these into the posted submission comment.
export function toggleStudentLibraryComment(section, studentId, comment) {
  const prev = section.students?.[studentId] ?? { kitchen: null, flagIds: [], present: true }
  return withStudent(section, studentId, { libraryComments: toggleId(prev.libraryComments, comment) })
}
