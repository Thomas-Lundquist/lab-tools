import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreStudent, scoreTermStudent, journalGapCount, journalGradedGaps, scoreFromDeductions, isUnitScore, isProfessionalismAssignment } from './scoring.js'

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
