import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreStudent, scoreTermStudent, scoreGroup, scoreTermGroup, applyTermOverrides, labInScope, journalGapCount, journalGradedGaps, scoreFromDeductions, isUnitScore, isProfessionalismAssignment, gradeLetter, gradeBreakdown, GRADE_LETTERS } from './scoring.js'

// labs: array of { score, points? } — score is a number, null (blank/ungraded),
// or 'EX' (excused). points defaults to 4 (the common case in the table).
function labsAndSubs(labs) {
  const defs = labs.map((l, i) => ({ id: `l${i}`, name: `Lab ${i + 1}`, pointsPossible: l.points ?? 4 }))
  const subs = {}
  labs.forEach((l, i) => {
    if (l.score === 'EX') subs[`l${i}`] = { score: null, excused: true }
    else subs[`l${i}`] = { score: l.score, excused: false }
  })
  return { defs, subs }
}

function score(labs) {
  const { defs, subs } = labsAndSubs(labs)
  return scoreStudent(subs, defs).value
}

// Term score with the given rollup settings (defaults: no threshold, no drop).
function term(labs, settings = {}) {
  const { defs, subs } = labsAndSubs(labs)
  return scoreTermStudent(subs, defs, settings)
}

// Plain average on a 4-point scale; nothing dropped. Only labs a student was
// present for count (DECISIONS.md, 2026-12-14) — a graded 0 is an unresolved
// absence, excluded from the average just like a blank or excused lab.
test('two labs average', () => {
  assert.equal(score([{ score: 4 }, { score: 3 }]), 3.5)
})

test('an unexcused absence (a graded 0) is excluded from the average, not counted as 0', () => {
  assert.equal(score([{ score: 4 }, { score: 0 }]), 4)
  assert.equal(score([{ score: 4 }, { score: 4 }, { score: 0 }, { score: 0 }]), 4)
})

test('the lowest lab is not dropped at the Unit/plain-average level', () => {
  assert.equal(score([{ score: 4 }, { score: 4 }, { score: 1 }]), 3)
})

test('a single absence leaves no score to average', () => {
  assert.equal(score([{ score: 0 }]), null)
})

test('excused and blank labs are not counted', () => {
  assert.equal(score([{ score: 3 }, { score: 'EX' }, { score: null }]), 3)
})

test('nothing counted gives no score', () => {
  assert.equal(score([{ score: null }, { score: 'EX' }]), null)
})

test('rounded to 2 decimals', () => {
  assert.equal(score([{ score: 4 }, { score: 3 }, { score: 3 }]), 3.33)
})

test('scaled to 4 points', () => {
  assert.equal(score([{ score: 10, points: 10 }, { score: 5, points: 10 }]), 3)
})

test('a makeup turns an excluded absence into a counted score', () => {
  const before = score([{ score: 4 }, { score: 0 }, { score: 0 }, { score: 4 }])
  const after = score([{ score: 4 }, { score: 3 }, { score: 0 }, { score: 4 }])
  assert.deepEqual([before, after], [4, 3.67])
})

test('deductions: no marks is full marks', () => {
  assert.equal(scoreFromDeductions(0), 4)
})

test('deductions: default table matches the confirmed staircase', () => {
  assert.equal(scoreFromDeductions(1), 3)
  assert.equal(scoreFromDeductions(2), 3)
  assert.equal(scoreFromDeductions(3), 2)
  assert.equal(scoreFromDeductions(4), 2)
  assert.equal(scoreFromDeductions(5), 1)
  assert.equal(scoreFromDeductions(6), 1)
  assert.equal(scoreFromDeductions(7), 0)
})

test('deductions: never goes below 0', () => {
  assert.equal(scoreFromDeductions(20), 0)
})

test('deductions: custom step sizes', () => {
  assert.equal(scoreFromDeductions(1, { pointsPerStep: 2, marksPerStep: 1 }), 2)
  assert.equal(scoreFromDeductions(2, { pointsPerStep: 2, marksPerStep: 1 }), 0)
})

// A Term's own score is a flat average of every lab in the Term, not grouped
// by Unit (DECISIONS.md, 2026-12-14, replacing the 2026-11-12 "average of
// Units" rule) — present/graded labs only, nothing dropped by default.
test('a Term is a flat average of its present/graded labs', () => {
  assert.equal(term([{ score: 4 }, { score: 2 }]).value, 3)
})

test('a blank lab is left out of the Term, not counted as 0', () => {
  assert.equal(term([{ score: 4 }, { score: null }]).value, 4)
})

test('a Term with no scores yet has no score', () => {
  assert.equal(term([{ score: null }, { score: 'EX' }]).value, null)
})

test('an unexcused absence is excluded from the Term average and tracked separately', () => {
  const r = term([{ score: 4 }, { score: 4 }, { score: 0 }])
  assert.equal(r.value, 4)
  assert.equal(r.absent, 1)
  assert.equal(r.insufficientEvidence, false)
})

// Insufficient evidence: too many unexcused absences forces a flat 0, no
// matter how good the few present labs were.
test('count-mode threshold: crossing it forces a 0', () => {
  const labs = [{ score: 4 }, { score: 0 }, { score: 0 }, { score: 0 }]
  const under = term(labs, { thresholdMode: 'count', thresholdValue: 4 })
  const over = term(labs, { thresholdMode: 'count', thresholdValue: 3 })
  assert.equal(under.insufficientEvidence, false)
  assert.equal(under.value, 4)
  assert.equal(over.insufficientEvidence, true)
  assert.equal(over.value, 0)
})

test('percent-mode threshold: crossing the percentage of labs offered forces a 0', () => {
  const labs = [{ score: 4 }, { score: 4 }, { score: 0 }, { score: 0 }] // 2 of 4 = 50%
  const under = term(labs, { thresholdMode: 'percent', thresholdValue: 60 })
  const over = term(labs, { thresholdMode: 'percent', thresholdValue: 50 })
  assert.equal(under.insufficientEvidence, false)
  assert.equal(over.insufficientEvidence, true)
  assert.equal(over.value, 0)
})

test('a threshold value of 0 disables the insufficient-evidence check', () => {
  const r = term([{ score: 0 }, { score: 0 }, { score: 0 }], { thresholdMode: 'count', thresholdValue: 0 })
  assert.equal(r.insufficientEvidence, false)
})

// Drop-lowest: the course's configured number of lowest present/graded labs
// are dropped before averaging, capped so at least one always remains.
test('drop-lowest removes the configured number of lowest labs', () => {
  const r = term([{ score: 1 }, { score: 2 }, { score: 4 }, { score: 4 }], { dropLowest: 1 })
  assert.equal(r.value, 3.33) // drops the 1, averages [2, 4, 4]
  assert.equal(r.droppedCount, 1)
})

test('drop-lowest never drops the last remaining lab', () => {
  const r = term([{ score: 2 }], { dropLowest: 5 })
  assert.equal(r.value, 2)
  assert.equal(r.droppedCount, 0)
})

test('drop-lowest of 0 drops nothing', () => {
  const r = term([{ score: 1 }, { score: 4 }], { dropLowest: 0 })
  assert.equal(r.value, 2.5)
  assert.equal(r.droppedCount, 0)
})

test('insufficient evidence short-circuits before drop-lowest', () => {
  const r = term([{ score: 4 }, { score: 0 }, { score: 0 }], { thresholdMode: 'count', thresholdValue: 2, dropLowest: 5 })
  assert.equal(r.insufficientEvidence, true)
  assert.equal(r.value, 0)
  assert.equal(r.droppedCount, 0)
})

// A lab's journal already graded, professionalism still blank: a sign grading
// was simply never finished, not that nothing happened that day.
test('journalGapCount flags a graded journal with a still-blank professionalism score', () => {
  const labs = [{ id: 'p1', journalAssignmentId: 'j1' }]
  const subs = { j1: { score: 10, excused: false } }
  assert.equal(journalGapCount(subs, labs), 1)
})

test('journalGapCount does not flag a lab once professionalism is scored', () => {
  const labs = [{ id: 'p1', journalAssignmentId: 'j1' }]
  const subs = { j1: { score: 10, excused: false }, p1: { score: 3, excused: false } }
  assert.equal(journalGapCount(subs, labs), 0)
})

test('journalGapCount does not flag a lab whose journal is still blank', () => {
  const labs = [{ id: 'p1', journalAssignmentId: 'j1' }]
  const subs = {}
  assert.equal(journalGapCount(subs, labs), 0)
})

test('journalGapCount skips standalone labs (no journal)', () => {
  const labs = [{ id: 'p1', journalAssignmentId: null }]
  assert.equal(journalGapCount({}, labs), 0)
})

test('journalGradedGaps finds the gap directly from two submission maps', () => {
  const journalSubs = { s1: { score: 10, excused: false }, s2: { score: null, excused: false } }
  const profSubs = { s1: { score: null, excused: false } }
  assert.deepEqual(journalGradedGaps(profSubs, journalSubs), ['s1'])
})

// isUnitScore / isProfessionalismAssignment — must never both match the same assignment name.
test('isUnitScore matches a unit-score assignment', () => {
  assert.equal(isUnitScore('Safety and Sanitation Professionalism (Unit Score)'), true)
})

test('isUnitScore does not match a plain lab professionalism assignment', () => {
  assert.equal(isUnitScore('Cobb Salad Lab Professionalism'), false)
})

test('isProfessionalismAssignment and isUnitScore are mutually exclusive for a unit-score assignment', () => {
  const name = 'Safety and Sanitation Professionalism (Unit Score)'
  assert.equal(isProfessionalismAssignment(name), false)
  assert.equal(isUnitScore(name), true)
})

// --- labInScope: a lab scoped to specific sections/students via Canvas's
// "only visible to overrides" must not count toward a student it was never
// assigned (e.g. a B-day-only lab in an A-day student's rollup). ---

test('labInScope: a lab visible to everyone is always in scope', () => {
  const lab = { onlyVisibleToOverrides: false, overrides: [] }
  assert.equal(labInScope(lab, { userId: '1', sectionId: 'sB' }), true)
})

test('labInScope: a section override only covers that section', () => {
  const lab = { onlyVisibleToOverrides: true, overrides: [{ courseSectionId: 'sB', studentIds: null }] }
  assert.equal(labInScope(lab, { userId: '1', sectionId: 'sB' }), true)
  assert.equal(labInScope(lab, { userId: '2', sectionId: 'sA' }), false)
})

test('labInScope: a student-only override covers just those students', () => {
  const lab = { onlyVisibleToOverrides: true, overrides: [{ courseSectionId: null, studentIds: ['7'] }] }
  assert.equal(labInScope(lab, { userId: '7', sectionId: 'sA' }), true)
  assert.equal(labInScope(lab, { userId: '8', sectionId: 'sA' }), false)
})

test('labInScope: only visible to overrides but no override at all is out of scope for everyone', () => {
  const lab = { onlyVisibleToOverrides: true, overrides: [] }
  assert.equal(labInScope(lab, { userId: '1', sectionId: 'sA' }), false)
})

// --- scoreGroup/scoreTermGroup: each student is scored only against labs
// actually in scope for them ---

test('scoreGroup excludes a lab from a student it was never assigned, but counts it for one who was', () => {
  const students = [{ userId: 'a', sectionId: 'sA' }, { userId: 'b', sectionId: 'sB' }]
  const labs = [
    { id: 'all', name: 'All periods', pointsPossible: 4, onlyVisibleToOverrides: false, overrides: [] },
    { id: 'bOnly', name: 'B-day only', pointsPossible: 4, onlyVisibleToOverrides: true, overrides: [{ courseSectionId: 'sB', studentIds: null }] },
  ]
  const submissionsByStudent = {
    a: { all: { score: 4, excused: false } }, // never assigned bOnly — no submission row at all
    b: { all: { score: 4, excused: false }, bOnly: { score: 2, excused: false } },
  }
  const [ra, rb] = scoreGroup(students, labs, submissionsByStudent)
  assert.equal(ra.value, 4, 'A-day student: only the all-periods lab counts')
  assert.equal(ra.notes.some(n => n.includes('B-day only')), false, 'no stray blank note for a lab never assigned')
  assert.equal(rb.value, 3, 'B-day student: both labs count, averaging to 3')
})

test('scoreTermGroup keeps an out-of-scope lab out of the insufficient-evidence denominator', () => {
  const students = [{ userId: 'a', sectionId: 'sA' }]
  const labs = [
    { id: 'l1', name: 'Lab 1', pointsPossible: 4, onlyVisibleToOverrides: false, overrides: [] },
    { id: 'l2', name: 'Lab 2 (absent)', pointsPossible: 4, onlyVisibleToOverrides: false, overrides: [] },
    { id: 'bOnly', name: 'B-day only', pointsPossible: 4, onlyVisibleToOverrides: true, overrides: [{ courseSectionId: 'sB', studentIds: null }] },
  ]
  // 1 of 2 in-scope labs absent = 50%. If the B-day-only lab leaked into the
  // denominator it would read as 1 of 3 (33%).
  const submissionsByStudent = { a: { l1: { score: 4, excused: false }, l2: { score: 0, excused: false } } }
  const [result] = scoreTermGroup(students, labs, submissionsByStudent, { thresholdMode: 'percent', thresholdValue: 50 })
  assert.equal(result.insufficientEvidence, true, '1 of 2 in-scope labs absent should cross a 50% threshold')
})

// --- applyTermOverrides: a teacher-typed Term score substituted in ahead of
// push/display, leaving every other field (absent/notes/droppedCount) alone ---

test('applyTermOverrides substitutes only the overridden student\'s value', () => {
  const students = [{ userId: 'a' }, { userId: 'b' }]
  const results = [{ value: 2, absent: 1, notes: ['note a'] }, { value: 3, absent: 0, notes: [] }]
  const out = applyTermOverrides(students, results, { a: 3.6 })
  assert.deepEqual(out[0], { value: 3.6, absent: 1, notes: ['note a'], computedValue: 2, overridden: true })
  assert.equal(out[1], results[1], 'untouched student keeps the exact same result object')
})

test('applyTermOverrides is a no-op with no overrides for this term', () => {
  const students = [{ userId: 'a' }]
  const results = [{ value: 2 }]
  assert.deepEqual(applyTermOverrides(students, results), results)
  assert.deepEqual(applyTermOverrides(students, results, {}), results)
})

// --- gradeLetter/gradeBreakdown: GSD's 9-12 proficiency-based scale,
// a pre-push sanity check only (never written to Canvas) ---

test('gradeLetter matches every bracket at its low edge and comfortably inside it', () => {
  assert.equal(gradeLetter(0), 'F')
  assert.equal(gradeLetter(0.99), 'F')
  assert.equal(gradeLetter(1.00), 'D-')
  assert.equal(gradeLetter(1.32), 'D-')
  assert.equal(gradeLetter(1.33), 'D')
  assert.equal(gradeLetter(1.65), 'D')
  assert.equal(gradeLetter(1.66), 'D+')
  assert.equal(gradeLetter(1.99), 'D+')
  assert.equal(gradeLetter(2.00), 'C-')
  assert.equal(gradeLetter(2.16), 'C-')
  assert.equal(gradeLetter(2.17), 'C')
  assert.equal(gradeLetter(2.33), 'C')
  assert.equal(gradeLetter(2.34), 'C+')
  assert.equal(gradeLetter(2.49), 'C+')
  assert.equal(gradeLetter(2.50), 'B-')
  assert.equal(gradeLetter(2.66), 'B-')
  assert.equal(gradeLetter(2.67), 'B')
  assert.equal(gradeLetter(2.83), 'B')
  assert.equal(gradeLetter(2.84), 'B+')
  assert.equal(gradeLetter(2.99), 'B+')
  assert.equal(gradeLetter(3.00), 'A-')
  assert.equal(gradeLetter(3.50), 'A-')
  assert.equal(gradeLetter(3.51), 'A')
  assert.equal(gradeLetter(4.00), 'A')
})

test('gradeLetter is null for no score yet', () => {
  assert.equal(gradeLetter(null), null)
})

test('gradeBreakdown counts each student once, leaving no-score students out of the letter counts', () => {
  const results = [{ value: 3.8 }, { value: 3.8 }, { value: 2.1 }, { value: 0.5 }, { value: null }]
  const b = gradeBreakdown(results)
  assert.equal(b.counts.A, 2)
  assert.equal(b.counts['C-'], 1)
  assert.equal(b.counts.F, 1)
  assert.equal(b.noScore, 1)
  assert.equal(b.total, 5)
  assert.equal(GRADE_LETTERS[0], 'A', 'display order is best first')
  assert.equal(GRADE_LETTERS[GRADE_LETTERS.length - 1], 'F')
})
