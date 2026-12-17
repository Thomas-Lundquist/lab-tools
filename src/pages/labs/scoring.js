// Term professionalism scoring. Originally ported from the standalone
// "professionalism-by-unit.html" tool; the rules changed on 2026-11-02 (see
// DECISIONS.md) once at-home makeups made an absence zero a placeholder rather
// than a final grade, again on 2026-11-12 to fix how a Term combined its
// Units, and again on 2026-12-14 to drop Unit-level scoring entirely.
//
// Rules (2026-12-14):
//   - Only labs a student was present for count. A score of 0 or less on a
//     present/graded lab means an unresolved (unexcused) absence — it is
//     excluded from the average entirely, the same as a blank or excused lab,
//     not averaged in as a 0. (A present student's flag-derived score floors
//     at the course's configured minimum (Course Settings; default 1, never
//     allowed to reach 0) — see kitchenScoring.js/labGrading.js — so a graded
//     0 only ever means absence.)
//   - A Term's score is a plain average of its own labs' 4-point scores
//     ((score / pointsPossible) * 4), counting only present/graded labs, after
//     two course-configurable adjustments:
//       1. Insufficient evidence: if the student's unexcused-absence count (or
//          percentage of labs offered) meets or exceeds the course's
//          threshold, the Term score is a flat 0 — there isn't enough
//          evidence to average, as opposed to a thin, cherry-picked sample.
//       2. Drop-lowest: the course can configure dropping its N lowest
//          present/graded labs before averaging. Capped so at least one lab
//          always remains.
//   - Ungraded/unsubmitted labs are "blank": not counted, but noted, and never
//     count toward the insufficient-evidence threshold. Excused labs are the
//     same. Only unexcused absences count toward that threshold.
//   - Units (Canvas Modules) no longer have their own score or push — they're
//     a read-only breakdown in the Scoring tab. See DECISIONS.md, 2026-12-14,
//     which replaces the 2026-11-12 "Term averages Unit scores" rule.
//
// classifyLabs/scoreStudent/scoreGroup are generic over "a list of labs with
// an id/name/pointsPossible and a submission lookup" — used for the read-only
// Unit breakdown (plain average, nothing dropped, no threshold).
// scoreTermStudent/scoreTermGroup build on classifyLabs with the
// insufficient-evidence and drop-lowest rules above. Nothing here touches
// Canvas.

export const round2 = x => Math.round((x + Number.EPSILON) * 100) / 100
export const fmt = x => String(round2(x))

// Granite School District's secondary (9-12) proficiency-based grading
// scale, for the Scoring tab's pre-push grade breakdown — a letter is never
// written anywhere, just a quick sanity check of where students land before
// pushing their Term score to Canvas. Ascending by threshold; `gradeLetter`
// picks the highest bracket a score qualifies for.
const GRADE_SCALE = [
  { grade: 'F', min: 0 },
  { grade: 'D-', min: 1.00 },
  { grade: 'D', min: 1.33 },
  { grade: 'D+', min: 1.66 },
  { grade: 'C-', min: 2.00 },
  { grade: 'C', min: 2.17 },
  { grade: 'C+', min: 2.34 },
  { grade: 'B-', min: 2.50 },
  { grade: 'B', min: 2.67 },
  { grade: 'B+', min: 2.84 },
  { grade: 'A-', min: 3.00 },
  { grade: 'A', min: 3.51 },
]
// Display order, best first.
export const GRADE_LETTERS = [...GRADE_SCALE].reverse().map(g => g.grade)

export function gradeLetter(value) {
  if (value == null) return null
  let letter = GRADE_SCALE[0].grade
  for (const { grade, min } of GRADE_SCALE) {
    if (value >= min) letter = grade
    else break
  }
  return letter
}

// results: scoreTermGroup()/scoreGroup() output. Counts how many students
// land in each letter grade; `noScore` is students with no Term score yet
// (left out of the letter counts, not folded into F).
export function gradeBreakdown(results) {
  const counts = Object.fromEntries(GRADE_LETTERS.map(g => [g, 0]))
  let noScore = 0
  for (const r of results) {
    const letter = gradeLetter(r.value)
    if (letter == null) noScore++
    else counts[letter]++
  }
  return { counts, noScore, total: results.length }
}

// A lab's professionalism assignment has "professionalism" in its name, but
// so do the unit/term score assignments this tool (the Scoring tab)
// creates — e.g. "Safety and Sanitation Professionalism (Unit Score)". Those
// must never be counted as labs themselves, or a unit's own score assignment
// would feed back into its average once created. See PLAN.md Section 3.
const PROFESSIONALISM_RE = /professionalism/i
const SCORE_ASSIGNMENT_RE = /\((unit|term) score\)/i
export const isProfessionalismAssignment = name => PROFESSIONALISM_RE.test(name) && !SCORE_ASSIGNMENT_RE.test(name)

// Picks out a course's unit-score assignments specifically — the *input* to
// Term rollup in ScoringPanel.jsx, as opposed to isProfessionalismAssignment's
// job of excluding them from lab rollup.
export const isUnitScore = name => /\(unit score\)/i.test(name)
// Either kind of score assignment this tool pushes to (Unit or Term).
export const isScoreAssignment = name => SCORE_ASSIGNMENT_RE.test(name)

const toFour = (score, points) => (points && points > 0 ? (score / points) * 4 : score)
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// Whether a lab was actually assigned to this student — a lab scoped to only
// A-day (or only B-day, or specific students) via Canvas's "only visible to
// overrides" must not count toward a student it was never given, or it both
// pollutes their notes and inflates the insufficient-evidence threshold's
// denominator with labs they could never have attended. A lab visible to
// everyone (no overrides) is always in scope.
// lab: { onlyVisibleToOverrides, overrides: [{ courseSectionId, studentIds }] }
// student: { userId, sectionId }
export function labInScope(lab, student) {
  if (!lab.onlyVisibleToOverrides) return true
  return (lab.overrides ?? []).some(o =>
    (o.courseSectionId && o.courseSectionId === student.sectionId) ||
    (o.studentIds && o.studentIds.includes(student.userId)))
}

// Attendance's deduction scoring: each deduction "mark" is a reason picked
// for a present student. Marks cost a full step immediately, then another
// step every `marksPerStep` marks after that (ceil, not floor) — e.g. with
// the defaults, 1 mark -> 3, 2 marks -> 3, 3 marks -> 2, 4 marks -> 2, ...
// Never goes below 0 regardless of pointsPossible.
export function scoreFromDeductions(markCount, { pointsPossible = 4, pointsPerStep = 1, marksPerStep = 2 } = {}) {
  if (markCount <= 0) return pointsPossible
  const steps = Math.ceil(markCount / marksPerStep)
  return Math.max(0, pointsPossible - steps * pointsPerStep)
}

// Classifies one student's submission on one lab assignment.
//   submission: { score: number|null, excused: boolean } | undefined (no submission row at all)
export function readSubmission(submission) {
  if (!submission || submission.excused) return { state: 'excused' }
  if (submission.score === null || submission.score === undefined) return { state: 'blank' }
  return { state: 'score', value: submission.score }
}

// Classifies every lab for one student: which ones feed an average (present,
// graded, > 0, converted to a 4-point scale) and which don't — blank/excused
// are noted but otherwise ignored, and a graded 0 or less is a present-but-
// unresolved absence, counted in `absent` but never in the pool.
// labs: [{ id, name, pointsPossible }]
// submissionsByAssignmentId: { [assignmentId]: { score, excused } | undefined } for one student
export function classifyLabs(submissionsByAssignmentId, labs) {
  const notes = []
  const pool = []
  let absent = 0

  for (const lab of labs) {
    const c = readSubmission(submissionsByAssignmentId[lab.id])
    if (c.state === 'score') {
      if (c.value <= 0) absent++
      else pool.push(toFour(c.value, lab.pointsPossible))
    } else if (c.state === 'blank') {
      notes.push(`${lab.name} is blank and wasn't counted`)
    } else if (c.state === 'excused') {
      notes.push(`Excused from ${lab.name}`)
    }
  }

  return { pool, absent, notes }
}

// Plain average of a student's present/graded labs — nothing dropped, no
// threshold. Used for the read-only Unit breakdown; the Term's own score
// comes from scoreTermStudent below.
export function scoreStudent(submissionsByAssignmentId, labs) {
  const { pool, absent, notes } = classifyLabs(submissionsByAssignmentId, labs)
  const counted = pool.length
  if (counted === 0) return { value: null, absent, counted, notes: ['No lab scores yet', ...notes] }
  if (absent) notes.unshift(`${plural(absent, 'unexcused absence')} not counted`)
  const avg = pool.reduce((a, v) => a + v, 0) / counted
  return { value: round2(avg), absent, counted, notes }
}

// students: [{ userId, ... }]; labs: the group's labs.
// submissionsByStudent: { [userId]: { [assignmentId]: { score, excused } } }
export function scoreGroup(students, labs, submissionsByStudent) {
  return students.map(s => scoreStudent(submissionsByStudent[s.userId] ?? {}, labs.filter(l => labInScope(l, s))))
}

// A Term's own score: present/graded labs only, a flat average across every
// lab in the Term (not grouped by Unit — DECISIONS.md, 2026-12-14), after:
//   1. Insufficient evidence — too many unexcused absences (course-configured
//      threshold, by count or by percent of labs offered) forces a flat 0.
//   2. Drop-lowest — the course's configured number of lowest present/graded
//      labs are dropped before averaging, capped so at least one remains.
// labs: the Term's flat lab list, [{ id, name, pointsPossible }].
// settings: { thresholdMode: 'count'|'percent', thresholdValue: number, dropLowest: number }
//   thresholdValue/dropLowest of 0 disables that rule.
export function scoreTermStudent(submissionsByAssignmentId, labs, settings = {}) {
  const { thresholdMode = 'count', thresholdValue = 0, dropLowest = 0 } = settings
  const { pool, absent, notes } = classifyLabs(submissionsByAssignmentId, labs)
  const totalLabs = labs.length

  const overThreshold = thresholdMode === 'percent'
    ? thresholdValue > 0 && totalLabs > 0 && (absent / totalLabs) * 100 >= thresholdValue
    : thresholdValue > 0 && absent >= thresholdValue
  if (overThreshold) {
    notes.unshift(`Insufficient evidence: ${plural(absent, 'unexcused absence')}`)
    return { value: 0, insufficientEvidence: true, absent, counted: 0, droppedCount: 0, notes }
  }

  const counted = pool.length
  if (counted === 0) {
    return { value: null, insufficientEvidence: false, absent, counted, droppedCount: 0, notes: ['No lab scores yet', ...notes] }
  }

  const sorted = [...pool].sort((a, b) => a - b)
  const dropN = Math.min(Math.max(0, dropLowest), sorted.length - 1)
  const kept = sorted.slice(dropN)
  const avg = kept.reduce((a, v) => a + v, 0) / kept.length

  if (dropN > 0) notes.unshift(`${plural(dropN, 'lowest lab')} dropped`)
  if (absent) notes.unshift(`${plural(absent, 'unexcused absence')} not counted`)
  return { value: round2(avg), insufficientEvidence: false, absent, counted: kept.length, droppedCount: dropN, notes }
}

// students: [{ userId, ... }]; labs: the Term's flat lab list.
// submissionsByStudent: { [userId]: { [assignmentId]: { score, excused } } }
// Each student is scored only against the labs actually in scope for them
// (labInScope) — a lab scoped to the other day type never reaches their pool,
// notes, or the insufficient-evidence denominator.
export function scoreTermGroup(students, labs, submissionsByStudent, settings = {}) {
  return students.map(s => scoreTermStudent(submissionsByStudent[s.userId] ?? {}, labs.filter(l => labInScope(l, s)), settings))
}

// Substitutes a teacher-typed override (storage/termOverrides.js) for a
// student's computed value, leaving every other field (absent,
// insufficientEvidence, droppedCount, notes) untouched — so the "why" Callouts
// elsewhere in the Scoring tab stay accurate even when `.value` is overridden.
// Every consumer of scoreTermGroup's output (display, groupStatus, planPush,
// gradeBreakdown, columnText) reads this result instead, so none of them need
// to know overrides exist.
// students/results: same order, scoreTermGroup's own shape.
// overridesForTerm: { [studentId]: number } | undefined (one Term's slice of termOverrides.js)
export function applyTermOverrides(students, results, overridesForTerm = {}) {
  return results.map((r, i) => {
    const ov = overridesForTerm[students[i]?.userId]
    return ov != null ? { ...r, value: ov, computedValue: r.value, overridden: true } : r
  })
}

// A lab's paired journal already has a real grade while its professionalism
// score is still blank — a sign grading was simply never finished for this
// student that day, not that nothing happened. profSub/journalSub are each
// { score, excused } | undefined, the same shape readSubmission consumes.
function hasJournalGap(profSub, journalSub) {
  const journalGraded = journalSub && journalSub.score != null && !journalSub.excused
  const profBlank = !profSub || (profSub.score == null && !profSub.excused)
  return journalGraded && profBlank
}

// subs: one student's submissionsByAssignmentId. labs: [{ id, journalAssignmentId }].
// Counts, across the given labs, how many have this gap for this student.
export function journalGapCount(subs, labs) {
  return labs.filter(lab => lab.journalAssignmentId && hasJournalGap(subs[lab.id], subs[lab.journalAssignmentId])).length
}

// students: [{ userId, ... }]; labs: as above.
// submissionsByStudent: { [userId]: { [assignmentId]: { score, excused } } }
export function journalGapGroup(students, labs, submissionsByStudent) {
  return students.map(s => journalGapCount(submissionsByStudent[s.userId] ?? {}, labs))
}

// Single-lab, roster-free version: which userIds have the gap, read straight
// off the two assignments' own submission lists (as { [userId]: { score,
// excused } } maps). For screens with no full student roster loaded — e.g.
// the Professionalism tab's list, which only loads assignments, not enrollments.
export function journalGradedGaps(profSubs, journalSubs) {
  return Object.keys(journalSubs).filter(userId => hasJournalGap(profSubs[userId], journalSubs[userId]))
}

// Fallback "copy as spreadsheet column" export (students in the same order
// passed to scoreGroup).
export function columnText(students, results, title, withHeader) {
  const lines = []
  if (withHeader) lines.push(title)
  students.forEach((s, i) => {
    const r = results[i]
    lines.push(r && r.value !== null ? String(r.value) : '')
  })
  return lines.join('\n')
}
