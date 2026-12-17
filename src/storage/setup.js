// Saved setup for the Labs tool (PLAN.md Section 4). Setup data only — course
// config, labs, terms, and settings. No student information is ever stored
// here; attendance state is re-derived live from Canvas instead (see
// AttendancePanel.jsx), so there is nothing student-identifying to keep in
// sync or clean up.
//
// There used to be a `units` store here (a lab's own id -> {name, order}
// grouping, picked in an old UnitPicker in what's now ProfessionalismPanel).
// It's gone: a lab's "unit" is now whichever Canvas Module it's assigned to,
// read live via
// api/modules.js, since the course's Modules already are the teacher's units
// and don't need a second, disconnected copy of the same grouping.

import { kvGet, kvSet } from './kv.js'
import { DEFAULT_FLAGS } from '../config/labFlags.js'

const STORAGE_KEY = 'setup'

export const DEFAULT_SETTINGS = {
  syncLabsToFocus: false,       // per-lab professionalism assignments -> Focus (SIS)
  syncUnitTermToFocus: true,    // unit/term score assignments -> Focus (SIS)
  // Deductions are the global lab flags (getFlags) and the comment bank is
  // global too (getCommentBank) — both edited on the main Settings page. The old
  // per-course deductionReasons / deductionPointsPerStep / deductionMarksPerStep
  // only fed the unwired ScorePanel and were removed; per-course commentLibrary
  // is read once, to seed the global bank.
  maxScore: 4,                  // value a top (perfect) lab posts; caps only the top tier, lower tiers unchanged
  minScore: 1,                  // lowest grade a present student can post; must stay above 0, or a bad-but-present score reads as an absence (scoring.js)
  mandatoryAttendanceScore: 1,  // score an unexcused absence posts on an attendanceRequired ("Lab Cleaning") lab; separate from minScore so the two can be tuned independently
  sendDeductionReasonsAsComment: false, // post a flag summary with each score
  zeroJournalWhenAbsent: true,
  journalDueOffsetDays: 1,      // Journal due date = lab date + this many days
  labCloseDateOffsetDays: 14,   // Journal close date = Journal due date + this many days
  professionalismTemplateId: null, // default template id (see Templates below) deployed into a new Professionalism assignment's description
  // Term rollup (scoring.js's scoreTermStudent) — DECISIONS.md, 2026-12-14.
  termAbsenceThresholdMode: 'count', // 'count' | 'percent' of labs offered
  termAbsenceThreshold: 3,           // unexcused absences (or percent, 0-100) before a Term scores a flat 0; 0 disables the check
  termDropLowest: 0,                 // lowest-scoring present/graded labs dropped before averaging a Term; 0 disables dropping
}

const DEFAULT_COURSE = {
  enabled: false,
  professionalismGroupId: null,
  sections: {},                 // sectionId -> { dayType: 'A' | 'B', excludedStudentIds: [] }
  settings: DEFAULT_SETTINGS,
}

const DEFAULTS = {
  courses: {},  // courseId -> course config (see DEFAULT_COURSE)
  labs: {},     // labId   -> { id, courseId, moduleId, name, professionalismAssignmentId, journalAssignmentId, dates: { sectionId: isoDate }, closeDates: { sectionId: isoDate } }
  terms: {},    // termId  -> { id, courseId, name, moduleIds: [] }
  templates: {}, // templateId -> { id, name, html } — see Templates below
}

export async function getSetup() {
  const stored = await kvGet(STORAGE_KEY)
  return { ...DEFAULTS, ...(stored ?? {}) }
}

async function saveSetup(setup) {
  await kvSet(STORAGE_KEY, setup)
  return setup
}

export async function getCourseSetup(courseId) {
  const setup = await getSetup()
  const course = setup.courses[courseId]
  if (!course) return { ...DEFAULT_COURSE, sections: {}, settings: { ...DEFAULT_SETTINGS } }
  return {
    ...DEFAULT_COURSE,
    ...course,
    sections: { ...course.sections },
    settings: { ...DEFAULT_SETTINGS, ...course.settings },
  }
}

export async function saveCourseSetup(courseId, patch) {
  const setup = await getSetup()
  const current = setup.courses[courseId] ?? DEFAULT_COURSE
  const updated = { ...current, ...patch }
  setup.courses = { ...setup.courses, [courseId]: updated }
  await saveSetup(setup)
  return updated
}

export async function saveSectionDayType(courseId, sectionId, dayType) {
  const course = await getCourseSetup(courseId)
  const sections = { ...course.sections, [sectionId]: { ...course.sections[sectionId], dayType } }
  return saveCourseSetup(courseId, { sections })
}

// Students Canvas mistakenly enrolled in this section alongside their real
// one. Excluded from this section's roster everywhere it's built (the Lab
// tab, the Unit/Term rollup) so they're graded only under their real section.
export async function saveSectionExclusions(courseId, sectionId, excludedStudentIds) {
  const course = await getCourseSetup(courseId)
  const sections = { ...course.sections, [sectionId]: { ...course.sections[sectionId], excludedStudentIds } }
  return saveCourseSetup(courseId, { sections })
}

export async function saveCourseSettings(courseId, patch) {
  const course = await getCourseSetup(courseId)
  const settings = { ...course.settings, ...patch }
  return saveCourseSetup(courseId, { settings })
}

// Resets a course back to DEFAULT_COURSE (Enabled, Professionalism group,
// sections, settings) and drops its Terms. Deliberately does not touch
// `labs` (pairings) — CourseSettingsModal's "Clear setup" calls
// deleteLabsForCourse separately, as its own opt-in choice, since dropping a
// pairing's Canvas Professionalism assignment is an irreversible Canvas
// write this module has no business deciding on its own.
export async function resetCourseSetup(courseId) {
  const setup = await getSetup()
  const courses = { ...setup.courses }
  delete courses[courseId]
  const terms = Object.fromEntries(Object.entries(setup.terms).filter(([, t]) => t.courseId !== courseId))
  setup.courses = courses
  setup.terms = terms
  await saveSetup(setup)
}

// ---- Labs ----
// A "lab" record is any Professionalism assignment this tool tracks. Two kinds,
// derived rather than stored (so no migration): a Pairing has a Journal
// attached, a Standalone (a scored day with no lab activity) doesn't.

export const isStandalone = lab => !lab.journalAssignmentId

export async function getLabs(courseId) {
  const setup = await getSetup()
  return Object.values(setup.labs).filter(l => l.courseId === courseId)
}

export async function saveLab(lab) {
  const setup = await getSetup()
  const id = lab.id ?? `lab_${Date.now()}`
  const updated = { ...setup.labs[id], ...lab, id }
  setup.labs = { ...setup.labs, [id]: updated }
  await saveSetup(setup)
  return updated
}

export async function deleteLab(labId) {
  const setup = await getSetup()
  const labs = { ...setup.labs }
  delete labs[labId]
  setup.labs = labs
  await saveSetup(setup)
}

// Local record only — the caller (CourseSettingsModal) is responsible for
// deleting each pairing's Canvas Professionalism assignment first, if the
// teacher chose not to preserve pairings.
export async function deleteLabsForCourse(courseId) {
  const setup = await getSetup()
  const labs = Object.fromEntries(Object.entries(setup.labs).filter(([, l]) => l.courseId !== courseId))
  setup.labs = labs
  await saveSetup(setup)
}

// ---- Terms ----

export async function getTerms(courseId) {
  const setup = await getSetup()
  return Object.values(setup.terms).filter(t => t.courseId === courseId)
}

export async function saveTerm(term) {
  const setup = await getSetup()
  const id = term.id ?? `term_${Date.now()}`
  const updated = { ...setup.terms[id], ...term, id }
  setup.terms = { ...setup.terms, [id]: updated }
  await saveSetup(setup)
  return updated
}

export async function deleteTerm(termId) {
  const setup = await getSetup()
  const terms = { ...setup.terms }
  delete terms[termId]
  setup.terms = terms
  await saveSetup(setup)
}

// ---- Lab flags ----
// The teacher-editable flag list, shared across every course (unlike the
// per-course `settings`), so one set of lab expectations applies everywhere.
// Stored as flag definitions ({ id, label, scope, severity }); a saved lab keeps
// only flag ids, so re-rating a flag minor<->major recomputes past labs. Absent
// until the first edit, so the built-in DEFAULT_FLAGS seed and stay improvable.
// Deliberately top-level: resetCourseSetup does NOT clear this.

export async function getFlags() {
  const setup = await getSetup()
  return setup.flags ?? DEFAULT_FLAGS
}

export async function saveFlags(flags) {
  const setup = await getSetup()
  setup.flags = flags
  await saveSetup(setup)
  return flags
}

// ---- Comment bank ----
// Reusable feedback comments, tapped per student in the Lab tab. One list for
// every course, edited on the main Settings page (Grading card), like the flags.
// It used to live per course (settings.commentLibrary). Until the first edit,
// the global list is the merge of every course's old list (first-seen order, no
// duplicates), so nothing is lost; saving writes the global list.

export function mergeCourseCommentLibraries(courses = {}) {
  return [...new Set(Object.values(courses).flatMap(c => c?.settings?.commentLibrary ?? []))]
}

export async function getCommentBank() {
  const setup = await getSetup()
  return setup.commentLibrary ?? mergeCourseCommentLibraries(setup.courses)
}

export async function saveCommentBank(list) {
  const setup = await getSetup()
  setup.commentLibrary = list
  await saveSetup(setup)
  return list
}

// ---- Assignment templates ----
// Reusable HTML, pasted or uploaded in Settings, one library shared by every
// course (like flags and the comment bank). A course picks one as its default
// (settings.professionalismTemplateId) and the Professionalism create form can
// override that per assignment; either way the chosen template's `html` is
// copied into the new Canvas assignment's description at creation time only —
// nothing here ever touches an assignment already created.

export async function getTemplates() {
  const setup = await getSetup()
  return Object.values(setup.templates ?? {})
}

export async function saveTemplate(template) {
  const setup = await getSetup()
  const id = template.id ?? `tmpl_${Date.now()}`
  const updated = { ...setup.templates[id], ...template, id }
  setup.templates = { ...setup.templates, [id]: updated }
  await saveSetup(setup)
  return updated
}

export async function deleteTemplate(id) {
  const setup = await getSetup()
  const templates = { ...setup.templates }
  delete templates[id]
  setup.templates = templates
  await saveSetup(setup)
}
