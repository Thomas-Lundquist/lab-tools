import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { Loader, Send, Copy, Check, Undo2, ChevronDown, ChevronUp, ChevronRight, X, Pencil, RefreshCw } from 'lucide-react'
import Card from '../../components/Card.jsx'
import Button from '../../components/Button.jsx'
import Callout from '../../components/Callout.jsx'
import FieldLabel from '../../components/FieldLabel.jsx'
import Select from '../../components/Select.jsx'
import TextField from '../../components/TextField.jsx'
import Modal from '../../components/Modal.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import Skeleton from '../../components/Skeleton.jsx'
import ChangedInCanvas from '../../components/ChangedInCanvas.jsx'
import { useToast } from '../../components/Toast.jsx'
import { usePinGate } from '../../security/usePinGate.jsx'
import { getAssignments, createAssignment, updateAssignment } from '../../api/assignments.js'
import { getAssignmentSubmissions } from '../../api/submissions.js'
import { getSections } from '../../api/sections.js'
import { getEnrollments } from '../../api/enrollments.js'
import { getModules } from '../../api/modules.js'
import { getCourseSetup, getLabs, getTerms, saveTerm, deleteTerm } from '../../storage/setup.js'
import { getRollups, recordPush, recordPushRevert } from '../../storage/rollups.js'
import { getTermOverrides, setTermOverride, clearTermOverride } from '../../storage/termOverrides.js'
import { mapLimit } from '../../utils/mapLimit.js'
import { scoreGroup, scoreTermGroup, applyTermOverrides, journalGapGroup, columnText, fmt, isProfessionalismAssignment, isScoreAssignment, gradeBreakdown, GRADE_LETTERS } from './scoring.js'
import { planPush, groupStatus, planPushRevert, runPush, runPushRevert, postedAfterPush } from './rollupPush.js'

// Scoring tab: a Term score is a flat average of every lab in the Term's
// Modules, counting only labs a student was present for, after the course's
// insufficient-evidence threshold and drop-lowest settings (scoring.js).
// Units (Modules) are a read-only breakdown only — nothing is computed or
// pushed at that level any more (DECISIONS.md, 2026-12-14). The Term shows
// whether Canvas is up to date, and pushes the way Commit Period does: a
// preview of exactly what changes, scores changed in Canvas held unless
// overwritten, and Revert for the last push (rollupPush.js).

const TERM_SUFFIX = 'Professionalism (Term Score)'
const norm = s => (s ?? '').trim().toLowerCase()

const toMap = subs => Object.fromEntries(subs.map(s => [s.userId, { score: s.score, excused: !!s.excused }]))

// active / dataVersion: the panel stays mounted while hidden (labs/App.jsx), so
// it reloads when it's shown again after a commit or a lab change elsewhere.
export default function ScoringPanel({ courseId, courseName, loadingCourse, active = true, dataVersion = 0 }) {
  const [assignments, setAssignments]   = useState([])
  const [students, setStudents]         = useState([])
  const [sections, setSections]         = useState([])
  const [submissionsByStudent, setSubmissionsByStudent] = useState({})
  const [modules, setModules]           = useState([])
  const [entries, setEntries]           = useState([])
  const [terms, setTerms]               = useState([])
  // Lifted up (rather than owned by TermsEditor) so its trigger button can sit
  // next to the "Terms" heading instead of buried below the whole list, where
  // it was hard to find.
  const [termsEditorOpen, setTermsEditorOpen] = useState(terms.length === 0)
  const [courseSetup, setCourseSetup]   = useState(null)
  const [rollups, setRollups]           = useState({})
  const [termOverrides, setTermOverrides] = useState({})
  const [loading, setLoading]           = useState(false)
  const [loadError, setLoadError]       = useState(null)
  const [reloadTick, setReloadTick]     = useState(0)
  const loadedVersion = useRef(dataVersion)

  // Shown again after something changed while hidden: reload.
  useEffect(() => {
    if (active && loadedVersion.current !== dataVersion) setReloadTick(t => t + 1)
  }, [active, dataVersion])

  useEffect(() => {
    if (!courseId) {
      setAssignments([]); setStudents([]); setSections([]); setSubmissionsByStudent({})
      setModules([]); setEntries([]); setTerms([]); setCourseSetup(null); setRollups({}); setTermOverrides({})
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    loadedVersion.current = dataVersion
    ;(async () => {
      try {
        const [asns, secs, enrollments, mods, entryList, termList, setup, roll, overrides] = await Promise.all([
          getAssignments(courseId),
          getSections(courseId),
          getEnrollments(courseId),
          getModules(courseId),
          getLabs(courseId),
          getTerms(courseId),
          getCourseSetup(courseId),
          getRollups(courseId),
          getTermOverrides(courseId),
        ])
        // Submissions for the labs, the Unit/Term score assignments, and each
        // lab's paired journal (for the "journal graded, professionalism still
        // blank" check below) — only published ones: Canvas refuses the whole
        // request ("invalid assignment ids", 403) if any id in it is
        // unpublished. Unpublished assignments can't hold grades anyway.
        const publishedIds = new Set(asns.filter(a => a.published).map(a => a.id))
        const journalIds = [...new Set(entryList.map(e => e.journalAssignmentId).filter(id => id && publishedIds.has(id)))]
        const relevantIds = [...new Set([
          ...asns.filter(a => a.published && (isProfessionalismAssignment(a.name) || isScoreAssignment(a.name))).map(a => a.id),
          ...journalIds,
        ])]
        // One request per assignment, six at a time. The course-wide endpoint
        // pages through every submission one page after another, which took
        // most of a minute on a real course.
        const subs = (await mapLimit(relevantIds, 6, id => getAssignmentSubmissions(courseId, id)
          .then(list => list.map(s => ({ ...s, assignmentId: id }))))).flat()
        if (cancelled) return

        const sectionByStudent = {}
        for (const sec of secs) {
          const excludedIds = new Set(setup.sections?.[sec.id]?.excludedStudentIds ?? [])
          for (const sid of sec.studentIds) {
            if (excludedIds.has(sid)) continue
            sectionByStudent[sid] = sec
          }
        }
        const byUser = new Map()
        for (const e of enrollments) {
          if (!byUser.has(e.userId)) {
            const sec = sectionByStudent[e.userId]
            byUser.set(e.userId, { userId: e.userId, userName: e.userName, sortName: e.userSortableName ?? e.userName ?? '', sectionName: sec?.name ?? '', sectionId: sec?.id ?? null })
          }
        }
        const byStudent = {}
        for (const s of subs) {
          if (!byStudent[s.userId]) byStudent[s.userId] = {}
          byStudent[s.userId][s.assignmentId] = { score: s.score, excused: s.excused }
        }
        setAssignments(asns)
        setStudents([...byUser.values()].sort((a, b) => a.sortName.localeCompare(b.sortName)))
        setSections(secs)
        setSubmissionsByStudent(byStudent)
        setModules(mods)
        setEntries(entryList)
        setTerms(termList)
        setCourseSetup(setup)
        setRollups(roll)
        setTermOverrides(overrides)
      } catch (err) {
        if (!cancelled) setLoadError(err.message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [courseId, reloadTick])

  // Each lab is a professionalism assignment; its Unit is the Module chosen for
  // it in the Professionalism tab. Labs with no Module (or not tracked) can't
  // be rolled up and are called out instead.
  const entryByAssignment = useMemo(() => Object.fromEntries(entries.map(e => [e.professionalismAssignmentId, e])), [entries])
  const labs = useMemo(() => assignments
    .filter(a => a.published && isProfessionalismAssignment(a.name) && !entryByAssignment[a.id]?.excludeFromRollup)
    .map(a => ({
      id: a.id, name: a.name, pointsPossible: a.pointsPossible, entry: entryByAssignment[a.id] ?? null,
      moduleId: entryByAssignment[a.id]?.moduleId ?? null, journalAssignmentId: entryByAssignment[a.id]?.journalAssignmentId ?? null,
      // Canvas's own scope for this assignment — which day-type/section a lab
      // was actually assigned to, so a Term can keep it out of a student it
      // was never given (scoring.js's labInScope). getAssignments' default
      // include already fetches both; no extra request needed here.
      onlyVisibleToOverrides: a.onlyVisibleToOverrides, overrides: a.overrides,
    })),
  [assignments, entryByAssignment])
  const unassignedLabs = labs.filter(l => !l.moduleId || !modules.some(m => m.id === l.moduleId))
  const untrackedCount = unassignedLabs.filter(l => !l.entry).length

  const findAssignment = useCallback(title => assignments.find(a => norm(a.name) === norm(title)) ?? null, [assignments])

  // Units (Modules) are a read-only breakdown — no score or push of their
  // own any more.
  const units = useMemo(() => modules
    .map(m => ({ key: m.id, name: m.name, moduleId: m.id, labs: labs.filter(l => l.moduleId === m.id) }))
    .filter(u => u.labs.length > 0),
  [modules, labs])

  // A Term's own score is a flat average of every lab in its Modules
  // (DECISIONS.md, 2026-12-14) — not grouped by Unit.
  const termGroups = useMemo(() => terms.map(t => ({
    key: t.id, name: t.name, moduleId: null,
    labs: labs.filter(l => l.moduleId && t.moduleIds.includes(l.moduleId)),
    title: `${t.name} ${TERM_SUFFIX}`,
  })), [terms, labs])

  const rollupSettings = useMemo(() => ({
    thresholdMode: courseSetup?.settings?.termAbsenceThresholdMode ?? 'count',
    thresholdValue: courseSetup?.settings?.termAbsenceThreshold ?? 0,
    dropLowest: courseSetup?.settings?.termDropLowest ?? 0,
  }), [courseSetup?.settings])

  function handleAssignmentCreated(created) {
    setAssignments(prev => [...prev, created])
  }

  function handleAssignmentRenamed(updated) {
    setAssignments(prev => prev.map(a => (a.id === updated.id ? updated : a)))
  }

  // Re-read one score assignment's submissions after a push or revert.
  async function refreshAssignment(assignmentId) {
    const subs = await getAssignmentSubmissions(courseId, assignmentId)
    setSubmissionsByStudent(prev => {
      const next = { ...prev }
      for (const s of subs) next[s.userId] = { ...next[s.userId], [assignmentId]: { score: s.score, excused: !!s.excused } }
      return next
    })
  }

  if (loading || loadingCourse) {
    return <div className="space-y-3"><Skeleton height="1.5rem" width="16rem" /><Skeleton height="8rem" /></div>
  }
  if (!courseId) return <EmptyState title="Select a course" body="Choose a course above to score Professionalism assignments." />
  if (loadError) {
    return <EmptyState title="Couldn't load scores" body={loadError} actions={<Button onClick={() => setReloadTick(t => t + 1)}>Try again</Button>} />
  }
  if (!labs.length) {
    return (
      <EmptyState
        title="No professionalism assignments found"
        body='No published assignment in this course has "professionalism" in its name. Create one in the Assignments tab first.'
      />
    )
  }

  const shared = {
    students, sections, submissionsByStudent, rollups, setRollups, termOverrides, setTermOverrides, courseId, courseName,
    postToSis: courseSetup?.settings?.syncUnitTermToFocus, findAssignment,
    groupId: courseSetup?.professionalismGroupId ?? null,
    onAssignmentCreated: handleAssignmentCreated, refreshAssignment,
  }

  return (
    <div className="space-y-8">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-[var(--color-text-muted)]">
          A Term score averages a student&rsquo;s present/graded labs across the Term&rsquo;s Modules. Excused and blank labs
          don&rsquo;t count; an unexcused absence (a lab scored 0) doesn&rsquo;t count either. Too many unexcused absences scores
          the Term a flat 0 instead, and the course can configure dropping its lowest lab(s) — both in Course Settings.
        </p>
        <Button variant="ghost" size="sm" icon={RefreshCw} onClick={() => setReloadTick(t => t + 1)}>Refresh</Button>
      </div>

      {unassignedLabs.length > 0 && (
        <Callout tone="warning">
          {unassignedLabs.length} professionalism assignment{unassignedLabs.length === 1 ? ' isn’t' : 's aren’t'} in any Unit or Term:{' '}
          {unassignedLabs.slice(0, 4).map(l => l.name).join(', ')}{unassignedLabs.length > 4 ? '…' : ''}.{' '}
          {untrackedCount > 0
            ? <>To count {unassignedLabs.length === 1 ? 'it' : 'them'}, link {untrackedCount === 1 ? 'it' : 'them'} in the Assignments tab (Link existing) and choose a Module.</>
            : <>Choose a Module for {unassignedLabs.length === 1 ? 'it' : 'them'} in the Assignments tab.</>}
        </Callout>
      )}

      <UnitBreakdown units={units} students={students} submissionsByStudent={submissionsByStudent} sections={sections} />

      <div className="space-y-3">
        <RollupLevel level="Term" groups={termGroups} rollupSettings={rollupSettings} {...shared}
          empty="Add a Term below and choose its Modules. Its score averages those Modules' present/graded labs."
          headerAction={
            <Button variant="secondary" size="sm" icon={termsEditorOpen ? X : Pencil} onClick={() => setTermsEditorOpen(o => !o)}>
              {termsEditorOpen ? 'Done editing Terms' : 'Edit Terms'}
            </Button>
          } />
        <TermsEditor courseId={courseId} terms={terms} setTerms={setTerms} modules={modules} open={termsEditorOpen}
          findAssignment={findAssignment} onAssignmentRenamed={handleAssignmentRenamed} />
      </div>
    </div>
  )
}

// ---- one level (Units or Terms): overview list + the selected group's detail ----

const STATUS_STYLE = {
  none:    'text-[var(--color-text-muted)]',
  current: 'text-[var(--color-success)]',
  stale:   'text-[var(--color-warning)]',
}
function statusText(st) {
  if (st.state === 'none') return 'Not pushed'
  if (st.state === 'current') return 'Up to date'
  return `Out of date (${st.count})`
}

function RollupLevel({ level, groups, empty, students, submissionsByStudent, findAssignment, rollupSettings, headerAction, termOverrides, ...rest }) {
  const [activeKey, setActiveKey] = useState(null)

  const computed = useMemo(() => groups.map(g => {
    const raw = scoreTermGroup(students, g.labs, submissionsByStudent, rollupSettings)
    const results = applyTermOverrides(students, raw, termOverrides?.[g.key])
    const target = findAssignment(g.title)
    const canvas = target ? Object.fromEntries(students.map(s => [s.userId, submissionsByStudent[s.userId]?.[target.id]]).filter(([, v]) => v)) : {}
    return { ...g, results, target, canvas, status: groupStatus({ exists: !!target, students, results, canvas }) }
  }), [groups, students, submissionsByStudent, findAssignment, rollupSettings, termOverrides])

  const active = computed.find(g => g.key === activeKey) ?? null

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-[var(--color-text-body)]">{level}s</h2>
        {headerAction}
      </div>
      {computed.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">{empty}</p>
      ) : (
        <Card padding="none" className="overflow-hidden">
          <ul className="divide-y divide-[var(--color-border-subtle)]">
            {computed.map(g => {
              const open = g.key === activeKey
              return (
                <li key={g.key}>
                  <button type="button" onClick={() => setActiveKey(open ? null : g.key)} aria-expanded={open}
                    className="w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-[var(--color-bg-hover)]">
                    {open ? <ChevronDown size={16} className="shrink-0 text-[var(--color-text-muted)]" /> : <ChevronRight size={16} className="shrink-0 text-[var(--color-text-muted)]" />}
                    <span className="flex-1 min-w-0 text-sm font-medium text-[var(--color-text-body)] truncate">{g.name}</span>
                    <span className="text-xs text-[var(--color-text-muted)] whitespace-nowrap">{g.labs.length} lab{g.labs.length === 1 ? '' : 's'}</span>
                    <span className={`text-xs font-medium whitespace-nowrap w-28 text-right ${STATUS_STYLE[g.status.state]}`}>{statusText(g.status)}</span>
                  </button>
                  {open && (
                    <div className="px-4 pb-4 pt-1 border-t border-[var(--color-border-subtle)]">
                      <GroupDetail level={level} group={active} students={students} submissionsByStudent={submissionsByStudent} {...rest} />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </Card>
      )}
    </section>
  )
}

// ---- Units: a read-only breakdown by Module. No score or push of their own
// any more — just a plain average of each student's present/graded labs in
// that Module, to help spot which Unit a problem is in (DECISIONS.md,
// 2026-12-14). ----

function UnitBreakdown({ units, students, submissionsByStudent, sections }) {
  const [activeKey, setActiveKey] = useState(null)
  const computed = useMemo(() => units.map(u => ({ ...u, results: scoreGroup(students, u.labs, submissionsByStudent) })), [units, students, submissionsByStudent])
  const active = computed.find(u => u.key === activeKey) ?? null

  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-[var(--color-text-body)]">Units</h2>
      {computed.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">Choose a Module for each Professionalism assignment in the Assignments tab. Each Module becomes a Unit here.</p>
      ) : (
        <Card padding="none" className="overflow-hidden">
          <ul className="divide-y divide-[var(--color-border-subtle)]">
            {computed.map(u => {
              const open = u.key === activeKey
              return (
                <li key={u.key}>
                  <button type="button" onClick={() => setActiveKey(open ? null : u.key)} aria-expanded={open}
                    className="w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-[var(--color-bg-hover)]">
                    {open ? <ChevronDown size={16} className="shrink-0 text-[var(--color-text-muted)]" /> : <ChevronRight size={16} className="shrink-0 text-[var(--color-text-muted)]" />}
                    <span className="flex-1 min-w-0 text-sm font-medium text-[var(--color-text-body)] truncate">{u.name}</span>
                    <span className="text-xs text-[var(--color-text-muted)] whitespace-nowrap">{u.labs.length} lab{u.labs.length === 1 ? '' : 's'}</span>
                  </button>
                  {open && (
                    <div className="px-4 pb-4 pt-1 border-t border-[var(--color-border-subtle)]">
                      <UnitDetail unit={active} students={students} submissionsByStudent={submissionsByStudent} sections={sections} />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </Card>
      )}
    </section>
  )
}

function UnitDetail({ unit, students, submissionsByStudent, sections }) {
  const { labs, results } = unit
  const progressByLab = useMemo(() => Object.fromEntries(labs.map(l => [l.id, labProgress(l, sections, submissionsByStudent)])), [labs, sections, submissionsByStudent])
  const coveredIds = new Set(Object.values(progressByLab).flat().map(p => p.id))
  const rows = students.map((student, i) => ({ student, r: results[i] })).filter(x => !coveredIds.size || coveredIds.has(x.student.sectionId))

  return (
    <div className="space-y-3">
      <p className="text-xs text-[var(--color-text-muted)]">Read-only — a plain average of present/graded labs in this Unit. Nothing here is pushed to Canvas.</p>
      <div className="border border-[var(--color-border)] rounded-[var(--radius-card)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[var(--color-border)] text-left text-[var(--color-text-muted)]">
              <th className="px-3 py-2 font-medium">Student</th>
              <th className="px-3 py-2 font-medium">Period</th>
              <th className="px-3 py-2 font-medium text-right bg-[var(--color-bg-hover)]">Unit</th>
              {labs.map(l => (
                <th key={l.id} className="px-3 py-2 font-medium text-right whitespace-nowrap max-w-[8rem] truncate" title={l.name}>{l.name}</th>
              ))}
              <th className="px-3 py-2 font-medium">Notes</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ student, r }) => (
              <tr key={student.userId} className="border-b border-[var(--color-border-subtle)] last:border-0">
                <td className="px-3 py-2">{student.userName}</td>
                <td className="px-3 py-2 whitespace-nowrap">{student.sectionName}</td>
                <td className="px-3 py-2 text-right font-semibold">{r.value == null ? '' : fmt(r.value)}</td>
                {labs.map(l => {
                  const sub = submissionsByStudent[student.userId]?.[l.id]
                  const has = sub && sub.score != null
                  return (
                    <td key={l.id} className={`px-3 py-2 text-right whitespace-nowrap ${has && sub.score <= 0 ? 'text-[var(--color-error)]' : ''}`}>
                      {has ? sub.score : sub?.excused ? 'EX' : ''}
                    </td>
                  )
                })}
                <td className="px-3 py-2 text-xs text-[var(--color-text-muted)] min-w-[12rem]">{r.notes.join('. ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Which periods have grades on a lab: a period counts once any of its students
// has a score (or excused). Periods come from the lab's dates when it has them
// (it was created here), otherwise every period with students.
function labProgress(lab, sections, submissionsByStudent) {
  const dated = Object.keys(lab.entry?.dates ?? {}).filter(id => lab.entry.dates[id])
  const relevant = sections.filter(s => s.studentIds.length && (dated.length ? dated.includes(s.id) : true))
  return relevant.map(sec => ({
    id: sec.id,
    name: sec.name,
    graded: sec.studentIds.some(uid => {
      const sub = submissionsByStudent[uid]?.[lab.id]
      return sub && (sub.score != null || sub.excused)
    }),
  }))
}

// One row's value for a given sortable column — 'name' (last name), 'period',
// 'term' (the rollup value itself), 'canvas' (what's posted there now), or a
// lab id (that lab's own Canvas score). Excused and blank cells have no
// numeric value and always sort last, regardless of direction.
function sortValue(x, key, target, submissionsByStudent) {
  if (key === 'name') return x.student.sortName || x.student.userName || ''
  if (key === 'period') return x.student.sectionName || ''
  if (key === 'term') return x.r.value
  const assignmentId = key === 'canvas' ? target?.id : key
  const sub = assignmentId ? submissionsByStudent[x.student.userId]?.[assignmentId] : null
  return sub && !sub.excused ? sub.score : null
}

// Nulls (blank/excused) always sort to the end; otherwise numbers compare
// numerically and everything else falls back to a locale string compare.
function compareRows(a, b, key, dir, target, submissionsByStudent) {
  const va = sortValue(a, key, target, submissionsByStudent)
  const vb = sortValue(b, key, target, submissionsByStudent)
  if (va == null && vb == null) return 0
  if (va == null) return 1
  if (vb == null) return -1
  const cmp = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))
  return dir === 'asc' ? cmp : -cmp
}

function GroupDetail({ level, group, students, sections, submissionsByStudent, rollups, setRollups, setTermOverrides, courseId, courseName, postToSis, groupId, onAssignmentCreated, refreshAssignment }) {
  const toast = useToast()
  const { requirePin } = usePinGate()
  const [sectionFilter, setSectionFilter] = useState('')
  const [overriding, setOverriding] = useState(null) // { studentId, studentName, draft } | null
  // Click a column header to sort by it (last name by default, matching the
  // roster's own order); click again to reverse. `key` is 'name' | 'period' |
  // 'term' | 'canvas' | a lab id — Notes is free text, not sortable.
  const [sort, setSort] = useState({ key: 'name', dir: 'asc' })
  const [showCopy, setShowCopy] = useState(false)
  const [withHeader, setWithHeader] = useState(true)
  const [copied, setCopied] = useState(false)
  const [pushing, setPushing] = useState(null)   // { plan, canvas } | { error } | {} while loading
  const [reverting, setReverting] = useState(null) // { changed } | { error } | {}
  const [overwrite, setOverwrite] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')

  const { results, target, title } = group
  const kind = 'term'
  const tracked = target ? rollups[target.id] : null
  const lastPush = tracked?.lastPush ?? null

  const progressByLab = useMemo(() => Object.fromEntries(group.labs.map(l => [l.id, labProgress(l, sections, submissionsByStudent)])), [group.labs, sections, submissionsByStudent])
  // A Term can't be pushed while one of its labs has no grades at all. Labs
  // graded in some periods but not others are only a warning: those students'
  // averages just leave that lab out for now.
  const ungraded = group.labs.filter(l => !progressByLab[l.id].some(p => p.graded))
  const partly = group.labs.filter(l => progressByLab[l.id].some(p => p.graded) && progressByLab[l.id].some(p => !p.graded))
  const blocked = ungraded.length > 0

  // Only students in the periods these labs cover; the rest have nothing here.
  const coveredIds = new Set(Object.values(progressByLab).flat().map(p => p.id))
  const rows = students.map((student, i) => ({ student, r: results[i] })).filter(x => !coveredIds.size || coveredIds.has(x.student.sectionId))
  const visibleRows = sectionFilter ? rows.filter(x => x.student.sectionId === sectionFilter) : rows
  const sortedRows = [...visibleRows].sort((a, b) => compareRows(a, b, sort.key, sort.dir, target, submissionsByStudent))
  function toggleSort(key) {
    setSort(prev => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }))
  }
  // A clickable column header, with an arrow when it's the active sort.
  function sortLabel(key, label) {
    const active = sort.key === key
    return (
      <button type="button" onClick={() => toggleSort(key)} className="inline-flex items-center gap-0.5 hover:text-[var(--color-text-body)]">
        {label}
        {active && (sort.dir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
      </button>
    )
  }
  const sectionOptions = sections.filter(s => s.studentIds.length && (!coveredIds.size || coveredIds.has(s.id))).map(s => ({ value: s.id, label: s.name }))
  const scoredCount = rows.filter(x => x.r.value != null).length
  // Where students land on the district's letter scale — a pre-push sanity
  // check, nothing here is ever written to Canvas. Respects the Period filter,
  // same students the table above is showing.
  const breakdown = gradeBreakdown(visibleRows.map(x => x.r))
  // An unresolved absence: a lab counted as a 0, not excused (scoring.js's
  // `absent`). Not a push blocker, just a nudge — this 0 only ever changes if
  // the professionalism score itself is edited (the Lab tab's Absent→Present
  // recommit, or a hand-typed Canvas edit); grading the paired journal is a
  // separate assignment entirely and never touches it.
  // Scored a flat 0 for insufficient evidence (too many unexcused absences —
  // the course's threshold in Course Settings).
  const insufficientRows = rows.filter(x => x.r.insufficientEvidence)
  // Below the insufficient-evidence threshold, but still has an absence to
  // resolve — kept separate from insufficientRows so the two Callouts don't
  // double up on the same student.
  const unresolvedRows = rows.filter(x => x.r.absent > 0 && !x.r.insufficientEvidence)
  // A course configured dropping its lowest lab(s); this student had at
  // least one dropped from their average.
  const droppedRows = rows.filter(x => x.r.droppedCount > 0)
  // A lab's journal already graded, professionalism still blank — grading was
  // simply never finished for that student, not that nothing happened.
  const journalGapCounts = useMemo(() => journalGapGroup(students, group.labs, submissionsByStudent), [students, group.labs, submissionsByStudent])
  const journalGapRows = students.map((student, i) => ({ student, gap: journalGapCounts[i] })).filter(x => x.gap > 0)
  const names = Object.fromEntries(students.map(s => [s.userId, s.userName]))

  const buildPlan = (canvas, ow) => planPush({ students, results, canvas, posted: tracked?.posted ?? null, overwrite: ow })

  async function readCanvas(t) {
    return t ? toMap(await getAssignmentSubmissions(courseId, t.id)) : {}
  }

  async function openPush() {
    const none = new Set()
    setOverwrite(none)
    setPushing({})
    try {
      const canvas = await readCanvas(target)
      setPushing({ plan: buildPlan(canvas, none), canvas })
    } catch (err) {
      setPushing({ error: err.message })
    }
  }

  function toggle(ids, on) {
    const next = new Set(overwrite)
    for (const id of ids) { if (on ?? !next.has(id)) next.add(id); else next.delete(id) }
    setOverwrite(next)
    if (pushing?.canvas) setPushing({ ...pushing, plan: buildPlan(pushing.canvas, next) })
  }

  async function doPush() {
    setBusy(true)
    try {
      let t = target
      if (!t) {
        t = await createAssignment(courseId, {
          name: title, pointsPossible: 4, gradingType: 'points', submissionTypes: ['none'], published: true, postToSis,
          // In the Professionalism group, with the labs (DECISIONS.md, 2026-11-02).
          ...(groupId ? { assignmentGroupId: groupId } : {}),
        })
        onAssignmentCreated(t)
      }
      // Re-read right before writing, so the plan acts on Canvas as it is now.
      const plan = buildPlan(await readCanvas(t), overwrite)
      const { failures, record } = await runPush(plan, {
        courseId, assignmentId: t.id, label: title, kind,
        onProgress: (d, n) => setProgress(`${d} of ${n} sent…`),
      })
      const nextTracked = await recordPush(courseId, t.id, { posted: postedAfterPush(plan, record), record })
      setRollups(prev => ({ ...prev, [t.id]: nextTracked }))
      await refreshAssignment(t.id)
      setPushing(null)
      if (failures.length) toast(`Pushed ${plan.summary.writes - failures.length} of ${plan.summary.writes} to "${title}"; ${failures.length} failed. Details: Settings › Testing › Diagnostics`, 'warning')
      else toast(`Pushed ${plan.summary.writes} score${plan.summary.writes === 1 ? '' : 's'} to "${title}"${plan.summary.held ? `; ${plan.summary.held} changed in Canvas left as is` : ''}`, 'success')
    } catch (err) {
      toast(`Could not push "${title}": ${err.message}`, 'error')
    } finally {
      setBusy(false)
      setProgress('')
    }
  }

  async function confirmPush() {
    const n = pushing?.plan?.summary.writes ?? 0
    await requirePin(
      { action: 'push_scoring_grades', summary: `Push ${n} ${level.toLowerCase()} score${n === 1 ? '' : 's'} to "${title}" in ${courseName}`, courseId, courseName },
      doPush,
    )
  }

  async function openRevert() {
    setOverwrite(new Set())
    setReverting({})
    try {
      setReverting(planPushRevert(lastPush, await readCanvas(target)))
    } catch (err) {
      setReverting({ error: err.message })
    }
  }

  async function doRevert() {
    setBusy(true)
    try {
      const { changed } = planPushRevert(lastPush, await readCanvas(target))
      const skip = new Set(changed.map(c => c.userId).filter(id => !overwrite.has(id)))
      const { failures, reverted } = await runPushRevert(lastPush, {
        courseId, assignmentId: target.id, label: title, kind, names, skip,
        onProgress: (d, n) => setProgress(`${d} of ${n} restored…`),
      })
      const failed = new Set(failures.map(f => f.userId))
      const nextTracked = await recordPushRevert(courseId, target.id, reverted.filter(id => !failed.has(id)))
      setRollups(prev => ({ ...prev, [target.id]: nextTracked }))
      await refreshAssignment(target.id)
      setReverting(null)
      if (failures.length) toast(`Reverted, but ${failures.length} score${failures.length === 1 ? '' : 's'} could not be restored. Details: Settings › Testing › Diagnostics`, 'warning')
      else toast(`Reverted the last push to "${title}"${skip.size ? `, leaving ${skip.size} changed in Canvas as is` : ''}`, 'success')
    } catch (err) {
      toast(`Could not revert: ${err.message}`, 'error')
    } finally {
      setBusy(false)
      setProgress('')
    }
  }

  async function confirmRevert() {
    await requirePin(
      { action: 'revert_scoring_push', summary: `Revert the last push to "${title}" in ${courseName}`, courseId, courseName },
      doRevert,
    )
  }

  // A manual score override is deliberate and consequential enough to
  // re-confirm every time (forcePrompt), unlike every other control here —
  // mirrors KitchenScorePanel.jsx's lab-level override.
  function saveOverriding() {
    const value = Number(overriding.draft)
    if (!Number.isFinite(value)) return
    const clamped = Math.min(4, Math.max(0, value))
    const { studentId, studentName } = overriding
    requirePin(
      { action: 'override_term_score', summary: `Override ${studentName}'s ${level.toLowerCase()} score on "${title}" to ${clamped} in ${courseName}`, courseId, courseName },
      async () => {
        const next = await setTermOverride(courseId, group.key, studentId, clamped)
        setTermOverrides(next)
        setOverriding(null)
      },
      { forcePrompt: true },
    )
  }

  function clearOverriding() {
    const { studentId, studentName } = overriding
    requirePin(
      { action: 'clear_term_score_override', summary: `Clear ${studentName}'s ${level.toLowerCase()} score override on "${title}" in ${courseName}`, courseId, courseName },
      async () => {
        const next = await clearTermOverride(courseId, group.key, studentId)
        setTermOverrides(next)
        setOverriding(null)
      },
      { forcePrompt: true },
    )
  }

  const copyText = columnText(students, results, title, withHeader)
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(copyText)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast('Copy was blocked by the browser. Select the text manually.', 'warning')
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-[var(--color-text-muted)]">
        Pushes to <span className="text-[var(--color-text-body)]">&ldquo;{title}&rdquo;</span>
        {target ? '' : ' (created on first push)'}. {scoredCount} of {rows.length} students have a score.
        {tracked?.pushedAt && <> Last pushed {fmtWhen(tracked.pushedAt)}.</>}
      </p>

      {/* Grading progress: which periods have grades on each lab. */}
      <div className="space-y-1.5">
        {group.labs.map(l => (
          <div key={l.id} className="flex items-start gap-3 text-xs">
            <span className="w-48 shrink-0 truncate text-[var(--color-text-body)]" title={l.name}>{l.name}</span>
            <span className="flex flex-wrap gap-1">
              {progressByLab[l.id].map(p => (
                <span key={p.id} className={`px-1.5 py-0.5 rounded-[var(--radius-control)] border ${p.graded
                  ? 'border-[var(--color-success)] text-[var(--color-success)]'
                  : 'border-[var(--color-border)] text-[var(--color-text-muted)]'}`}>
                  {p.graded ? '✓' : '–'} {p.name}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>

      {blocked && (
        <Callout tone="warning">Not graded in any period yet: {ungraded.map(l => l.name).join(', ')}. Grade every lab in this {level} before pushing it.</Callout>
      )}
      {!blocked && partly.length > 0 && (
        <p className="text-xs text-[var(--color-warning)]">
          {partly.length} lab{partly.length === 1 ? ' isn’t' : 's aren’t'} graded in every period yet. Students in those periods are averaged without {partly.length === 1 ? 'it' : 'them'} for now.
        </p>
      )}
      {insufficientRows.length > 0 && (
        <Callout tone="warning">
          {insufficientRows.length} student{insufficientRows.length === 1 ? '' : 's'} {insufficientRows.length === 1 ? 'scores' : 'score'} a flat 0 for insufficient
          evidence (too many unexcused absences — the threshold in Course Settings): {insufficientRows.slice(0, 6).map(x => x.student.userName).join(', ')}
          {insufficientRows.length > 6 ? `, +${insufficientRows.length - 6} more` : ''}.
        </Callout>
      )}
      {unresolvedRows.length > 0 && (
        <Callout tone="warning">
          {unresolvedRows.length} student{unresolvedRows.length === 1 ? '' : 's'} still {unresolvedRows.length === 1 ? 'has' : 'have'} an unresolved absence
          (a lab scored 0, not excused) in this {level}. This only changes if you edit the professionalism score itself — grading a makeup on the paired journal doesn't touch it.
        </Callout>
      )}
      {droppedRows.length > 0 && (
        <p className="text-xs text-[var(--color-text-muted)]">
          {droppedRows.length} student{droppedRows.length === 1 ? '' : 's'} {droppedRows.length === 1 ? 'has' : 'have'} their lowest lab(s) dropped per Course Settings.
        </p>
      )}
      {journalGapRows.length > 0 && (
        <Callout tone="warning">
          {journalGapRows.length} student{journalGapRows.length === 1 ? '' : 's'} {journalGapRows.length === 1 ? 'has' : 'have'} a graded journal but no
          professionalism score yet, on a lab in this {level}: {journalGapRows.slice(0, 6).map(x => x.student.userName).join(', ')}
          {journalGapRows.length > 6 ? `, +${journalGapRows.length - 6} more` : ''}.
        </Callout>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button icon={Send} onClick={openPush} disabled={!scoredCount || blocked}>Push to Canvas…</Button>
        {lastPush && target && (
          <Button variant="ghost" icon={Undo2} onClick={openRevert}>Revert last push ({fmtWhen(lastPush.at)})</Button>
        )}
        <Button variant="secondary" icon={Copy} onClick={() => setShowCopy(s => !s)}>
          {showCopy ? 'Hide spreadsheet column' : 'Copy as spreadsheet column'}
        </Button>
        <div className="flex items-center gap-2 ml-auto">
          <FieldLabel htmlFor={`sec-${group.key}`} className="mb-0">Period</FieldLabel>
          <Select id={`sec-${group.key}`} value={sectionFilter} onChange={setSectionFilter} className="w-44"
            options={[{ value: '', label: 'All periods' }, ...sectionOptions]} />
        </div>
      </div>

      {showCopy && (
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-[var(--color-text-secondary)]">
            <input type="checkbox" checked={withHeader} onChange={e => setWithHeader(e.target.checked)} />
            Include the title row
          </label>
          <textarea readOnly value={copyText} className="w-full min-h-[8rem] font-mono text-xs p-2 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-bg-page)]" />
          <Button size="sm" variant="secondary" icon={copied ? Check : Copy} onClick={handleCopy}>{copied ? 'Copied' : 'Copy'}</Button>
        </div>
      )}

      <div className="border border-[var(--color-border)] rounded-[var(--radius-card)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[var(--color-border)] text-left text-[var(--color-text-muted)]">
              <th className="px-3 py-2 font-medium">{sortLabel('name', 'Student')}</th>
              <th className="px-3 py-2 font-medium">{sortLabel('period', 'Period')}</th>
              <th className="px-3 py-2 font-medium text-right bg-[var(--color-bg-hover)]">{sortLabel('term', level)}</th>
              <th className="px-3 py-2 font-medium text-right">{sortLabel('canvas', 'In Canvas')}</th>
              {group.labs.map(l => (
                <th key={l.id} className="px-3 py-2 font-medium text-right whitespace-nowrap max-w-[8rem] truncate" title={l.name}>{sortLabel(l.id, l.name)}</th>
              ))}
              <th className="px-3 py-2 font-medium">Notes</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map(({ student, r }) => {
              const inCanvas = target ? submissionsByStudent[student.userId]?.[target.id] : null
              const shown = inCanvas ? (inCanvas.excused ? 'EX' : inCanvas.score ?? '') : ''
              const differs = r.value != null && !inCanvas?.excused && (inCanvas?.score == null || Number(inCanvas.score) !== r.value)
              return (
                <tr key={student.userId} className="border-b border-[var(--color-border-subtle)] last:border-0">
                  <td className="px-3 py-2">{student.userName}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{student.sectionName}</td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center justify-end gap-1">
                      {r.overridden && (
                        <span className="text-[0.65rem] text-[var(--color-text-muted)]" title={`Computed: ${r.computedValue == null ? '—' : fmt(r.computedValue)}`}>
                          (would be {r.computedValue == null ? '—' : fmt(r.computedValue)})
                        </span>
                      )}
                      <span className={`font-semibold ${r.overridden ? 'text-[var(--color-bauhaus-blue)]' : ''}`}>{r.value == null ? '' : fmt(r.value)}</span>
                      <button
                        type="button"
                        onClick={() => setOverriding({ studentId: student.userId, studentName: student.userName, draft: String(r.value ?? '') })}
                        title={r.overridden ? 'Change or clear this override' : `Manually override this ${level.toLowerCase()} score`}
                        aria-label={r.overridden ? `Change ${student.userName}'s score override` : `Override ${student.userName}'s score`}
                        className={`shrink-0 p-0.5 ${r.overridden ? 'text-[var(--color-bauhaus-blue)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-body)]'}`}
                      >
                        <Pencil size={12} />
                      </button>
                    </div>
                  </td>
                  <td className={`px-3 py-2 text-right ${differs && target ? 'text-[var(--color-warning)]' : 'text-[var(--color-text-muted)]'}`}>{shown}</td>
                  {group.labs.map(l => {
                    const sub = submissionsByStudent[student.userId]?.[l.id]
                    const has = sub && sub.score != null
                    return (
                      <td key={l.id} className={`px-3 py-2 text-right whitespace-nowrap ${has && sub.score <= 0 ? 'text-[var(--color-error)]' : ''}`}>
                        {has ? sub.score : sub?.excused ? 'EX' : ''}
                      </td>
                    )
                  })}
                  <td className="px-3 py-2 text-xs text-[var(--color-text-muted)] min-w-[12rem]">{r.notes.join('. ')}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="border border-[var(--color-border)] rounded-[var(--radius-card)] p-3 space-y-2">
        <p className="text-xs font-medium text-[var(--color-text-muted)]">
          Grade breakdown (GSD 9&ndash;12 scale) &mdash; {scoredCount} of {visibleRows.length} scored
        </p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {GRADE_LETTERS.map(g => (
            <span key={g} className="text-[var(--color-text-body)]">
              <strong>{g}</strong> <span className="text-[var(--color-text-muted)]">{breakdown.counts[g]}</span>
            </span>
          ))}
          {breakdown.noScore > 0 && (
            <span className="text-[var(--color-text-muted)]">No score yet: {breakdown.noScore}</span>
          )}
        </div>
      </div>

      {pushing && (
        <Modal
          title={`Push to "${title}"`}
          onClose={() => !busy && setPushing(null)}
          footer={<>
            <Button variant="secondary" onClick={() => setPushing(null)} disabled={busy}>Cancel</Button>
            <Button onClick={confirmPush} disabled={busy || !pushing.plan || pushing.plan.summary.writes === 0}>
              <span className="flex items-center gap-1.5">{busy && <Loader size={13} className="animate-spin" />}
                {pushing.plan ? `Push ${pushing.plan.summary.writes} change${pushing.plan.summary.writes === 1 ? '' : 's'}` : 'Push'}
              </span>
            </Button>
          </>}
        >
          <PushPreview pushing={pushing} target={target} title={title}
            unresolvedCount={unresolvedRows.length} journalGapCount={journalGapRows.length} insufficientCount={insufficientRows.length}
            onToggle={id => toggle([id])} onToggleAll={on => toggle(pushing.plan.students.filter(r => r.outside.length).map(r => r.userId), on)} />
          {busy && progress && <p className="text-xs text-[var(--color-text-muted)] mt-2">{progress}</p>}
        </Modal>
      )}

      {reverting && (
        <Modal
          title="Revert the last push?"
          onClose={() => !busy && setReverting(null)}
          footer={<>
            <Button variant="secondary" onClick={() => setReverting(null)} disabled={busy}>Cancel</Button>
            <Button variant="danger" onClick={confirmRevert} disabled={busy || !reverting.changed}>
              <span className="flex items-center gap-1.5">{busy && <Loader size={13} className="animate-spin" />}Revert</span>
            </Button>
          </>}
        >
          <div className="text-sm text-[var(--color-text-secondary)] space-y-3">
            <p>
              This puts back the {Object.keys(lastPush?.before ?? {}).length} score{Object.keys(lastPush?.before ?? {}).length === 1 ? '' : 's'} on &ldquo;{title}&rdquo; that
              the push at {fmtWhen(lastPush?.at)} changed.
            </p>
            {!reverting.changed && !reverting.error && <p className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]"><Loader size={12} className="animate-spin" />Checking Canvas…</p>}
            {reverting.error && <p className="text-xs text-[var(--color-error)]">Couldn&rsquo;t check Canvas: {reverting.error}</p>}
            {reverting.changed?.length > 0 && (
              <ChangedInCanvas verb="revert"
                students={reverting.changed.map(c => ({ ...c, userName: names[c.userId], overwriting: overwrite.has(c.userId) }))}
                onToggle={id => setOverwrite(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })}
                onToggleAll={on => setOverwrite(on ? new Set(reverting.changed.map(c => c.userId)) : new Set())} />
            )}
          </div>
          {busy && progress && <p className="text-xs text-[var(--color-text-muted)] mt-2">{progress}</p>}
        </Modal>
      )}

      {overriding && (
        <Modal
          title={`Override ${overriding.studentName}'s ${level.toLowerCase()} score`}
          onClose={() => setOverriding(null)}
          footer={<>
            {rows.find(x => x.student.userId === overriding.studentId)?.r.overridden && (
              <Button variant="danger" onClick={clearOverriding}>Clear override</Button>
            )}
            <Button variant="secondary" onClick={() => setOverriding(null)}>Cancel</Button>
            <Button onClick={saveOverriding}>Save</Button>
          </>}
        >
          <p className="text-xs text-[var(--color-text-muted)] mb-2">
            Replaces the computed average with whatever you enter, for this {level.toLowerCase()} only. Confirmed with a PIN each time it&rsquo;s set or cleared, and stays until you clear it &mdash; it survives any later change to the labs behind it.
          </p>
          <input
            type="number"
            autoFocus
            min={0}
            max={4}
            step="any"
            value={overriding.draft}
            onChange={e => setOverriding(o => ({ ...o, draft: e.target.value }))}
            aria-label={`Override score for ${overriding.studentName}`}
            className="w-full text-sm px-3 py-2 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-bg-page)] text-[var(--color-text-body)]"
          />
        </Modal>
      )}
    </div>
  )
}

function PushPreview({ pushing, target, title, unresolvedCount = 0, journalGapCount = 0, insufficientCount = 0, onToggle, onToggleAll }) {
  if (pushing.error) return <p className="text-sm text-[var(--color-error)]">Couldn&rsquo;t read Canvas to build the preview: {pushing.error}</p>
  if (!pushing.plan) return <p className="flex items-center gap-2 text-sm text-[var(--color-text-secondary)]"><Loader size={14} className="animate-spin" />Checking Canvas…</p>
  const { students, summary } = pushing.plan
  const changed = students.filter(r => r.outside.length)
  return (
    <div className="space-y-3 text-sm text-[var(--color-text-secondary)]">
      {!target && (
        <p className="text-[var(--color-text-body)]">
          Creates &ldquo;{title}&rdquo; (4 points) in the Professionalism group first.
        </p>
      )}
      {(unresolvedCount > 0 || journalGapCount > 0 || insufficientCount > 0) && (
        <p className="text-[var(--color-warning)]">
          {insufficientCount > 0 && <>{insufficientCount} student{insufficientCount === 1 ? '' : 's'} {insufficientCount === 1 ? 'scores' : 'score'} a flat 0 for insufficient evidence. </>}
          {unresolvedCount > 0 && <>{unresolvedCount} student{unresolvedCount === 1 ? '' : 's'} still {unresolvedCount === 1 ? 'has' : 'have'} an unresolved absence here. </>}
          {journalGapCount > 0 && <>{journalGapCount} student{journalGapCount === 1 ? '' : 's'} {journalGapCount === 1 ? 'has' : 'have'} a graded journal but no professionalism score yet.</>}
        </p>
      )}
      {summary.writes === 0 ? (
        <p className="text-[var(--color-text-body)]">{summary.held ? 'Nothing to send unless you choose Overwrite below.' : 'Canvas already matches. Nothing to send.'}</p>
      ) : (
        <ul className="space-y-0.5 text-[var(--color-text-body)]">
          {summary.posts > 0 && <li><strong>{summary.posts}</strong> score{summary.posts === 1 ? '' : 's'} to post</li>}
          {summary.clears > 0 && <li><strong>{summary.clears}</strong> score{summary.clears === 1 ? '' : 's'} cleared (no graded labs any more)</li>}
          {summary.unchanged > 0 && <li className="text-[var(--color-text-muted)]">{summary.unchanged} already up to date, skipped</li>}
        </ul>
      )}
      {summary.excused > 0 && <p className="text-xs text-[var(--color-text-muted)]">{summary.excused} excused on &ldquo;{title}&rdquo; in Canvas, left alone.</p>}
      {summary.noScore > 0 && <p className="text-xs text-[var(--color-text-muted)]">{summary.noScore} with no graded labs, skipped.</p>}
      {changed.length > 0 && <ChangedInCanvas students={changed} verb="push" onToggle={onToggle} onToggleAll={onToggleAll} />}
      <p>This changes real grades in Canvas. You can revert this push afterwards.</p>
    </div>
  )
}

// ---- Terms: which Modules each Term rolls up (moved here from Course Settings) ----

// `open` is owned by ScoringPanel (its trigger button lives in the "Terms"
// heading, via RollupLevel's headerAction) — this just renders the editor
// Card when open.
function TermsEditor({ courseId, terms, setTerms, modules, open, findAssignment, onAssignmentRenamed }) {
  const toast = useToast()
  const [newName, setNewName] = useState('')

  async function add() {
    const name = newName.trim()
    if (!name) return
    if (terms.some(t => norm(t.name) === norm(name))) { toast(`There's already a Term named "${name}".`, 'warning'); return }
    const term = await saveTerm({ courseId, name, moduleIds: [] })
    setTerms(prev => [...prev, term])
    setNewName('')
  }
  // Renames the Term itself, and — if its score assignment has already been
  // pushed — renames that Canvas assignment too (updateAssignment, same as
  // EditLabModal does for a lab's title), so the existing push history stays
  // on one assignment instead of the next push silently creating a new one
  // under the new name and orphaning the old.
  async function rename(term, name) {
    if (!name || name === term.name) return
    if (terms.some(t => t.id !== term.id && norm(t.name) === norm(name))) {
      toast(`There's already a Term named "${name}".`, 'warning')
      return
    }
    const oldTitle = `${term.name} ${TERM_SUFFIX}`
    const updated = await saveTerm({ ...term, name })
    setTerms(prev => prev.map(t => (t.id === updated.id ? updated : t)))
    const target = findAssignment(oldTitle)
    if (target) {
      try {
        const renamed = await updateAssignment(courseId, target.id, { name: `${name} ${TERM_SUFFIX}` })
        onAssignmentRenamed?.(renamed)
      } catch (err) {
        toast(`Term renamed, but couldn't rename "${oldTitle}" in Canvas: ${err.message}`, 'warning')
      }
    }
  }
  async function toggleModule(term, moduleId) {
    const moduleIds = term.moduleIds.includes(moduleId) ? term.moduleIds.filter(id => id !== moduleId) : [...term.moduleIds, moduleId]
    const updated = await saveTerm({ ...term, moduleIds })
    setTerms(prev => prev.map(t => (t.id === updated.id ? updated : t)))
  }
  async function remove(term) {
    await deleteTerm(term.id)
    setTerms(prev => prev.filter(t => t.id !== term.id))
  }

  // A Module in two Terms would count its labs in both.
  const termCount = id => terms.filter(t => t.moduleIds.includes(id)).length

  if (!open) return null
  return (
    <Card className="space-y-4">
      <p className="text-xs text-[var(--color-text-muted)]">
        Choose the Modules in each Term. Changing a Term doesn&rsquo;t touch Canvas until you push its score. Renaming a Term
        also renames its score assignment in Canvas, if it&rsquo;s already been pushed.
      </p>
      {terms.map(term => (
        <TermRow key={term.id} term={term} modules={modules} termCount={termCount}
          onToggleModule={toggleModule} onRemove={remove} onRename={rename} />
      ))}
      <div className="flex gap-2">
        <TextField value={newName} onChange={setNewName} placeholder="Term 1" className="max-w-xs" aria-label="New Term name"
          onKeyDown={e => e.key === 'Enter' && add()} />
        <Button variant="secondary" size="sm" onClick={add}>Add Term</Button>
      </div>
    </Card>
  )
}

// The Term's name field mirrors the local-string-then-commit-on-blur pattern
// used elsewhere (e.g. Course Settings' top/minimum score) — a half-typed
// name never gets clobbered by a re-render while the teacher is still typing.
function TermRow({ term, modules, termCount, onToggleModule, onRemove, onRename }) {
  const [name, setName] = useState(term.name)
  useEffect(() => { setName(term.name) }, [term.name])

  function commit() {
    const trimmed = name.trim()
    if (!trimmed) { setName(term.name); return }
    onRename(term, trimmed)
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <TextField value={name} onChange={setName} onBlur={commit}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
          aria-label={`Term name for ${term.name}`} className="max-w-xs font-medium" />
        <button onClick={() => onRemove(term)} aria-label={`Delete ${term.name}`} className="text-[var(--color-text-muted)] hover:text-[var(--color-error)]">
          <X size={14} />
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {modules.map(mod => {
          const included = term.moduleIds.includes(mod.id)
          const elsewhere = !included && termCount(mod.id) > 0
          return (
            <button key={mod.id} onClick={() => onToggleModule(term, mod.id)} aria-pressed={included}
              title={elsewhere ? 'Already in another Term' : undefined}
              className={`px-2.5 py-1 rounded-full border text-xs transition-colors ${included
                ? 'border-[var(--color-text-body)] text-[var(--color-text-body)] font-medium'
                : elsewhere ? 'border-[var(--color-border-subtle)] text-[var(--color-text-muted)] opacity-60'
                  : 'border-[var(--color-border)] text-[var(--color-text-muted)]'}`}>
              {included ? '✓ ' : ''}{mod.name}
            </button>
          )
        })}
        {modules.length === 0 && <p className="text-xs text-[var(--color-text-muted)]">No Modules in this course.</p>}
      </div>
    </div>
  )
}

function fmtWhen(iso) {
  if (!iso) return 'earlier'
  try {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  } catch {
    return 'earlier'
  }
}
