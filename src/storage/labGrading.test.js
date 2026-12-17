import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  emptyState, isUnsavedDraft, periodStatus, sameSection, activeSection, deriveStudentScore, deriveSectionScores,
  toggleKitchenFlag, setKitchenExceeded, setKitchenComment, setClassComment, toggleStudentFlag, setStudentKitchen, setPresent, setStudentExceeded,
  acceptCanvasScore, pickTeacherComment, setScoreOverride, clearScoreOverride,
} from './labGrading.js'

// A small section exercising every path: kitchen 1 has two minor flags
// (-> kitchenScore 2); kitchen 2 is clean + Exceeded (-> true 4); kitchen 3 is
// clean, not exceeded (-> the soft top / maxScore).
function sampleSection() {
  return {
    kitchens: {
      1: { flagIds: ['floor-not-swept', 'burners-left-on'], exceeded: false }, // 2 minor -> 2
      2: { flagIds: [], exceeded: true },                                       // clean + exceeded -> true 4
      3: { flagIds: [], exceeded: false },                                      // clean -> soft top (maxScore)
    },
    students: {
      s1: { kitchen: 1, flagIds: ['phone-out'], present: true }, // kitchen 1 (2 minor) minus 1 individual -> 1
      s2: { kitchen: 1, flagIds: [], present: false },           // absent -> 0
      s3: { kitchen: 2, flagIds: [], present: true },            // exceeded kitchen -> true 4
      s4: { kitchen: 3, flagIds: [], present: true },            // clean kitchen -> soft top
    },
  }
}

// --- deriveStudentScore ---

test('present student: kitchen score minus individual flags', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's1'), 1)
})

test('absent student scores 0 regardless of kitchen flags', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2'), 0)
})

// --- attendanceRequired: "Lab Cleaning"-style mandatory attendance ---

test('attendanceRequired: an unexcused absence scores 1 instead of 0', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2', 4, undefined, true), 1)
})

test('attendanceRequired: an excused absence is unaffected (stays 0, not 1)', () => {
  const section = sampleSection()
  section.students.s2.excused = true
  assert.equal(deriveStudentScore(section, 's2', 4, undefined, true), 0)
})

test('attendanceRequired: a present student is unaffected', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's1', 4, undefined, true), 1)
})

test('attendanceRequired defaults to off (existing callers are unaffected)', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2'), 0)
})

test('deriveSectionScores threads attendanceRequired through to every student', () => {
  assert.deepEqual(deriveSectionScores(sampleSection(), 4, undefined, true), { s1: 1, s2: 1, s3: 4, s4: 4 })
})

// --- minScore: the course's configured lowest grade (Course Settings) ---

test('a custom minScore raises a present student\'s floor', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's1', 4, undefined, false, 2), 2)
})

test('minScore does not affect a plain (non-attendanceRequired) absence', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2', 4, undefined, false, 2), 0)
})

test('attendanceRequired falls back to minScore, not a hardcoded 1, when mandatoryAttendanceScore is not given', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2', 4, undefined, true, 2), 2)
})

test('deriveSectionScores threads minScore through to every student', () => {
  assert.deepEqual(deriveSectionScores(sampleSection(), 4, undefined, false, 2), { s1: 2, s2: 0, s3: 4, s4: 4 })
})

// --- mandatoryAttendanceScore: a separate, tunable floor for attendanceRequired's absence score ---

test('mandatoryAttendanceScore overrides minScore for an unexcused absence', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2', 4, undefined, true, 1, 3), 3)
})

test('mandatoryAttendanceScore does not affect a present student\'s floor', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's1', 4, undefined, true, 1, 3), 1)
})

test('deriveSectionScores threads mandatoryAttendanceScore through independently of minScore', () => {
  assert.deepEqual(deriveSectionScores(sampleSection(), 4, undefined, true, 2, 3), { s1: 2, s2: 3, s3: 4, s4: 4 })
})

test('exceeded kitchen flows through to the student', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's3'), 4)
})

test('unknown student derives null', () => {
  assert.equal(deriveStudentScore(sampleSection(), 'nope'), null)
})

test('deriveSectionScores returns every student', () => {
  assert.deepEqual(deriveSectionScores(sampleSection()), { s1: 1, s2: 0, s3: 4, s4: 4 })
})

// --- maxScore: cap only the top tier ---

test('a clean (top) kitchen posts as the configured max score', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's4', 3.6), 3.6)
})

test('Exceeded posts a true 4, bypassing the lowered max score', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's3', 3.6), 4)
})

test('lower tiers are untouched by a lowered max score', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's1', 3.6), 1) // kitchen 1 (2 minor) - 1 flag -> 1
})

test('absent stays 0 with a lowered max score', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's2', 3.6), 0)
})

test('deriveSectionScores caps only the soft top across the section', () => {
  // s3 is Exceeded -> true 4 (uncapped); s4 is a clean kitchen -> soft 3.6.
  assert.deepEqual(deriveSectionScores(sampleSection(), 3.6), { s1: 1, s2: 0, s3: 4, s4: 3.6 })
})

test('max score defaults to 4 (no change)', () => {
  assert.equal(deriveStudentScore(sampleSection(), 's4'), 4)
})

// --- isUnsavedDraft / activeSection (two-slot: committed vs draft) ---

test('fresh empty state is not an unsaved draft', () => {
  assert.equal(isUnsavedDraft(emptyState()), false)
})

test('a populated draft slot is an unsaved draft', () => {
  assert.equal(isUnsavedDraft({ committed: null, draft: { kitchens: {}, students: {} } }), true)
})

test('committed with no draft is NOT a draft', () => {
  assert.equal(isUnsavedDraft({ committed: { kitchens: {}, students: {} }, committedAt: 't', draft: null }), false)
})

test('activeSection prefers the draft, then committed, then empty', () => {
  const committed = { kitchens: { 1: { flagIds: [], exceeded: true } }, students: {} }
  const draft = { kitchens: { 1: { flagIds: ['floor-not-swept'], exceeded: false } }, students: {} }
  assert.equal(activeSection({ draft, committed }), draft)
  assert.equal(activeSection({ draft: null, committed }), committed)
  assert.deepEqual(activeSection(emptyState()), { kitchens: {}, students: {} })
})

// --- pure transforms: moving a student between kitchens (absence swap) ---

test('moving a student to a new kitchen rescoreds them', () => {
  let section = sampleSection()
  // s1 was in kitchen 1 (-> 1 after their individual flag). Move to kitchen 2 (exceeded).
  section = setStudentKitchen(section, 's1', 2)
  assert.equal(deriveStudentScore(section, 's1'), 3) // kitchen 4, minus one individual flag
})

test('toggling a kitchen flag updates every present student in it', () => {
  let section = sampleSection()
  // A critical crosses the 1-critical threshold, so the kitchen drops to 2 and
  // the exceeded toggle no longer applies.
  section = toggleKitchenFlag(section, 2, 'equipment-on-unattended')
  assert.equal(deriveStudentScore(section, 's3'), 2)
})

test('any flag cancels the exceeded upgrade (only a clean kitchen earns the true 4)', () => {
  let section = sampleSection()
  section = toggleKitchenFlag(section, 2, 'dishes-left-unwashed') // 1 minor -> tier 3, no longer clean
  assert.equal(deriveStudentScore(section, 's3'), 3) // the minor pulls it off the top; exceeded does not apply
})

test('clearing exceeded drops a clean kitchen from the true 4 to the soft cap', () => {
  let section = sampleSection()
  section = setKitchenExceeded(section, 2, false)
  assert.equal(deriveStudentScore(section, 's3', 3.6), 3.6) // clean, not exceeded -> maxScore
})

test('toggling an individual flag is reversible', () => {
  let section = sampleSection()
  section = toggleStudentFlag(section, 's3', 'ignored-correction') // 4 -> 3
  assert.equal(deriveStudentScore(section, 's3'), 3)
  section = toggleStudentFlag(section, 's3', 'ignored-correction') // back to 4
  assert.equal(deriveStudentScore(section, 's3'), 4)
})

test('individual exceeded lifts one student to 4 even when the kitchen is not', () => {
  let section = sampleSection() // s1 is in kitchen 1 (2 minor -> kitchen score 2)
  // Clear s1's individual flag first, then mark them exceeded.
  section = toggleStudentFlag(section, 's1', 'phone-out') // remove the flag
  section = setStudentExceeded(section, 's1', true)
  assert.equal(deriveStudentScore(section, 's1'), 4)
})

test('individual exceeded is ignored when the student has an individual flag', () => {
  let section = sampleSection() // s1 has one individual flag (phone-out)
  section = setStudentExceeded(section, 's1', true)
  assert.equal(deriveStudentScore(section, 's1'), 1) // flag wins: kitchen 2 minus 1 flag
})

test('individual exceeded does not change other students in the kitchen', () => {
  let section = sampleSection()
  section = toggleStudentFlag(section, 's1', 'phone-out')
  section = setStudentExceeded(section, 's1', true)
  // s2 shares kitchen 1 but is absent -> still 0; nobody else is lifted.
  assert.equal(deriveStudentScore(section, 's2'), 0)
})

test('marking present/absent flips the score to and from zero', () => {
  let section = sampleSection()
  section = setPresent(section, 's3', false)
  assert.equal(deriveStudentScore(section, 's3'), 0)
  section = setPresent(section, 's3', true)
  assert.equal(deriveStudentScore(section, 's3'), 4)
})

// --- individual Minor/Major (2026-11-02): weighted like kitchen flags ---

test('an individual Major drops two tiers, a Minor one; never below 1', () => {
  const byId = {
    k1: { id: 'k1', scope: 'kitchen', severity: 'minor' },
    im: { id: 'im', scope: 'individual', severity: 'minor' },
    iM: { id: 'iM', scope: 'individual', severity: 'critical' },
    old: { id: 'old', scope: 'individual' }, // saved before severities existed
  }
  const sec = flags => ({ kitchens: { 1: { flagIds: [] }, 2: { flagIds: ['k1'] } }, students: { s: { kitchen: 1, present: true, flagIds: flags } } })
  assert.equal(deriveStudentScore(sec(['im']), 's', 4, byId), 3)
  assert.equal(deriveStudentScore(sec(['iM']), 's', 4, byId), 2)
  assert.equal(deriveStudentScore(sec(['im', 'iM']), 's', 4, byId), 1)
  assert.equal(deriveStudentScore(sec(['iM', 'iM']), 's', 4, byId), 1, 'floor at 1')
  assert.equal(deriveStudentScore(sec(['old']), 's', 4, byId), 3, 'no severity counts as Minor')
  assert.equal(deriveStudentScore(sec(['gone']), 's', 4, byId), 3, 'a removed flag still counts as Minor, as before')
})

test('built-in individual flags are all Minor, so existing labs keep their scores', async () => {
  const { INDIVIDUAL_FLAGS } = await import('../config/labFlags.js')
  assert.ok(INDIVIDUAL_FLAGS.every(f => f.severity === 'minor'))
})

// --- a draft identical to the commit isn't unsaved work ---

test('a draft that matches the commit (ignoring defaults) is not unsaved', () => {
  const committed = { kitchens: { 1: { flagIds: ['a'], exceeded: false } }, students: { s1: { kitchen: 1, flagIds: [], present: true } } }
  const draft = { kitchens: { 1: { flagIds: ['a'], exceeded: false }, 2: { flagIds: [], exceeded: false } },
    students: { s1: { kitchen: 1, flagIds: [], present: true, excused: false, comment: '' } } }
  assert.equal(sameSection(draft, committed), true)
  assert.equal(isUnsavedDraft({ committed, draft }), false)
  assert.equal(periodStatus({ committed, draft }), 'done')
})

test('a real edit is still unsaved', () => {
  const committed = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true } } }
  const draft = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: false } } }
  assert.equal(periodStatus({ committed, draft }), 'draft')
  assert.equal(periodStatus({ committed: null, draft }), 'draft', 'never committed')
})

// --- pinnedScore: accepting Canvas's score instead of deriving one from flags
// (DECISIONS.md, 2026-11-13) ---

test('a pinned score bypasses kitchen/flag derivation entirely', () => {
  const section = {
    kitchens: { 1: { flagIds: ['equipment-on-unattended'], exceeded: false } }, // would otherwise be 2
    students: { s1: { kitchen: 1, flagIds: [], present: true, pinnedScore: 3.5 } },
  }
  assert.equal(deriveStudentScore(section, 's1'), 3.5)
})

test('absent still wins over a stale pinned score', () => {
  const section = { kitchens: {}, students: { s1: { present: false, pinnedScore: 2 } } }
  assert.equal(deriveStudentScore(section, 's1'), 0)
})

test('a pin is ignored once an individual flag is present (defends a sync-merge race)', () => {
  // kitchen score 4 (no kitchen) minus 1 Minor flag -> 3, NOT the pinned 1.
  const section = { kitchens: {}, students: { s1: { kitchen: null, flagIds: ['phone-out'], present: true, pinnedScore: 1 } } }
  assert.equal(deriveStudentScore(section, 's1'), 3, 'a differing pin is ignored, not honored, once flagIds is non-empty')
})

test('acceptCanvasScore: a real score pins it and clears flags', () => {
  const section = { kitchens: {}, students: { s1: { kitchen: 2, flagIds: ['phone-out'], present: false, exceeded: true } } }
  const next = acceptCanvasScore(section, 's1', { score: 2.5, excused: false })
  assert.deepEqual(next.students.s1, { kitchen: 2, flagIds: [], present: true, excused: false, exceeded: false, pinnedScore: 2.5, scoreOverride: null })
})

test('acceptCanvasScore: Canvas\'s own 0 reuses the absence convention, no pin', () => {
  const section = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true, pinnedScore: 9 } } }
  const next = acceptCanvasScore(section, 's1', { score: 0, excused: false })
  assert.equal(next.students.s1.present, false)
  assert.equal(next.students.s1.pinnedScore, null)
  assert.equal(deriveStudentScore(next, 's1'), 0)
})

test('acceptCanvasScore: excused sets present:false alongside excused:true (so the mismatch clears)', () => {
  const section = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true } } }
  const next = acceptCanvasScore(section, 's1', { score: null, excused: true })
  assert.equal(next.students.s1.present, false)
  assert.equal(next.students.s1.excused, true)
  assert.equal(next.students.s1.pinnedScore, null)
})

test('pickTeacherComment: picks the teacher\'s latest comment by createdAt', () => {
  const items = [
    { comment: 'older', authorId: 't1', createdAt: '2026-11-01T00:00:00Z' },
    { comment: 'not mine', authorId: 'other', createdAt: '2026-11-12T00:00:00Z' },
    { comment: 'newer', authorId: 't1', createdAt: '2026-11-10T00:00:00Z' },
  ]
  assert.equal(pickTeacherComment(items, 't1'), 'newer')
})

test('pickTeacherComment: null with no match, no teacherUserId, or no comments', () => {
  assert.equal(pickTeacherComment([{ comment: 'x', authorId: 'other' }], 't1'), null)
  assert.equal(pickTeacherComment([{ comment: 'x', authorId: 't1' }], null), null)
  assert.equal(pickTeacherComment([], 't1'), null)
  assert.equal(pickTeacherComment(undefined, 't1'), null)
})

test('sameSection treats a pinnedScore-only difference as a real change', () => {
  const a = { kitchens: {}, students: { s1: { kitchen: null, flagIds: [], present: true } } }
  const b = { kitchens: {}, students: { s1: { kitchen: null, flagIds: [], present: true, pinnedScore: 2 } } }
  assert.equal(sameSection(a, b), false)
})

test('toggleStudentFlag, setStudentKitchen, setStudentExceeded, and setPresent each clear a pinned score', () => {
  const pinned = () => ({ kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true, pinnedScore: 3 } } })
  assert.equal(toggleStudentFlag(pinned(), 's1', 'phone-out').students.s1.pinnedScore, null)
  assert.equal(setStudentKitchen(pinned(), 's1', 2).students.s1.pinnedScore, null)
  assert.equal(setStudentExceeded(pinned(), 's1', true).students.s1.pinnedScore, null)
  assert.equal(setPresent(pinned(), 's1', false).students.s1.pinnedScore, null)
})

// --- scoreOverride: a teacher-typed score that wins over everything, and
// persists until explicitly cleared (unlike pinnedScore above) ---

test('a score override wins over absence, pinnedScore, and flags', () => {
  const section = {
    kitchens: { 1: { flagIds: ['equipment-on-unattended'], exceeded: false } },
    students: { s1: { kitchen: 1, flagIds: ['phone-out'], present: false, pinnedScore: 1, scoreOverride: 3.5 } },
  }
  assert.equal(deriveStudentScore(section, 's1'), 3.5)
})

test('setScoreOverride / clearScoreOverride set and remove the field', () => {
  const base = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true } } }
  const overridden = setScoreOverride(base, 's1', 2)
  assert.equal(overridden.students.s1.scoreOverride, 2)
  assert.equal(deriveStudentScore(overridden, 's1'), 2)
  assert.equal(clearScoreOverride(overridden, 's1').students.s1.scoreOverride, null)
})

test('sameSection treats a scoreOverride-only difference as a real change', () => {
  const a = { kitchens: {}, students: { s1: { kitchen: null, flagIds: [], present: true } } }
  const b = { kitchens: {}, students: { s1: { kitchen: null, flagIds: [], present: true, scoreOverride: 2 } } }
  assert.equal(sameSection(a, b), false)
})

test('unlike pinnedScore, toggleStudentFlag/setStudentKitchen/setStudentExceeded/setPresent do NOT clear a score override', () => {
  const overridden = () => ({ kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true, scoreOverride: 3 } } })
  assert.equal(toggleStudentFlag(overridden(), 's1', 'phone-out').students.s1.scoreOverride, 3)
  assert.equal(setStudentKitchen(overridden(), 's1', 2).students.s1.scoreOverride, 3)
  assert.equal(setStudentExceeded(overridden(), 's1', true).students.s1.scoreOverride, 3)
  assert.equal(setPresent(overridden(), 's1', false).students.s1.scoreOverride, 3)
})

test('acceptCanvasScore clears a score override in all three branches', () => {
  const section = () => ({ kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true, scoreOverride: 3 } } })
  assert.equal(acceptCanvasScore(section(), 's1', { score: 2.5, excused: false }).students.s1.scoreOverride, null)
  assert.equal(acceptCanvasScore(section(), 's1', { score: 0, excused: false }).students.s1.scoreOverride, null)
  assert.equal(acceptCanvasScore(section(), 's1', { score: null, excused: true }).students.s1.scoreOverride, null)
})

test('sameSection sees class and kitchen comment edits, ignoring blanks', () => {
  const base = { kitchens: {}, students: { s1: { kitchen: 1, flagIds: [], present: true } } }
  assert.equal(sameSection(setClassComment(base, 'Hi'), base), false)
  assert.equal(sameSection(setKitchenComment(base, 1, 'Wipe down'), base), false)
  assert.equal(sameSection(setClassComment(setKitchenComment(base, 1, '  '), ''), base), true)
})
