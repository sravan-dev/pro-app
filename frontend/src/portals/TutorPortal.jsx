import React, { useState, useEffect } from 'react';
import { api, SESSIONS_CHANGED } from '../api';
import { useAuth } from '../context/AuthContext';
import Sidebar from '../components/Sidebar';
import KPICard from '../components/KPICard';
import DataTable from '../components/DataTable';
import Calendar from '../components/Calendar';
import SessionCard from '../components/SessionCard';
import SessionDock from '../components/SessionDock';
import TutorMyProfile from '../components/TutorMyProfile';
import MeetingsManager from '../components/MeetingsManager';
import usePersistedTab from '../hooks/usePersistedTab';
import { MainSkeleton } from '../components/Skeleton';
import { formatMoney as fmtMoney } from '../utils/money';

export default function TutorPortal() {
  const { user } = useAuth();
  const [activeTab, setActiveTab] = usePersistedTab('tab:tutor');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeSession, setActiveSession] = useState(null);
  const [sessionMinimized, setSessionMinimized] = useState(false);
  const [showSessionForm, setShowSessionForm] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState(null);
  const [showScheduleCalendar, setShowScheduleCalendar] = useState(false);
  const [sessionForm, setSessionForm] = useState({ course_id: '', student_id: '', start_time: '', end_time: '' });
  const [message, setMessage] = useState('');
  const [currency, setCurrency] = useState('INR');
  const [attendance, setAttendance] = useState([]);
  const [recordings, setRecordings] = useState([]);
  const [playUrl, setPlayUrl] = useState(null);
  const [studentDetail, setStudentDetail] = useState(null);
  const [studentDetailLoading, setStudentDetailLoading] = useState(false);
  const [availSlots, setAvailSlots] = useState([]);
  const [showAvailForm, setShowAvailForm] = useState(false);
  const [availForm, setAvailForm] = useState({ start_time: '', end_time: '', note: '' });

  const loadRecordings = () => api.getMeetingRecords().then(setRecordings).catch(() => {});
  const loadAvailability = () => api.getAvailability().then(setAvailSlots).catch(() => {});

  const deleteRecording = async (id) => {
    if (!window.confirm('Delete this recording? This permanently removes the file.')) return;
    try { await api.deleteMeetingRecord(id); setRecordings((r) => r.filter((x) => x.record_id !== id)); }
    catch (err) { setMessage(err.message || 'Failed to delete recording'); }
  };

  // Force a `.webm` download name — older rows stored a playback_url without an
  // extension, which made the browser save an unrecognised, unplayable file.
  const recordingFileName = (r) => {
    const slug = (r.course_name || 'recording').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'recording';
    return `${slug}-${r.record_id}.webm`;
  };

  const openStudentDetail = async (student) => {
    setStudentDetail(null);
    setStudentDetailLoading(true);
    try {
      const detail = await api.getStudentDetail(student.id);
      setStudentDetail(detail);
    } catch (err) {
      setMessage(err.message || 'Failed to load student');
    } finally {
      setStudentDetailLoading(false);
    }
  };

  useEffect(() => {
    const fetchData = async () => {
      try {
        const d = await api.portalData();
        setData(d);
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
    const interval = setInterval(fetchData, 30000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    api.getAppSettings().then((s) => setCurrency(s.currency || 'INR')).catch(() => {});
  }, []);

  // Refresh session statuses after a session is joined/left/ended here, and
  // every 15s while the tab is visible (students joining flips it to Live).
  useEffect(() => {
    const refresh = () => { if (!document.hidden) api.portalData().then(setData).catch(() => {}); };
    window.addEventListener(SESSIONS_CHANGED, refresh);
    const t = setInterval(refresh, 15000);
    return () => { window.removeEventListener(SESSIONS_CHANGED, refresh); clearInterval(t); };
  }, []);

  // Prefetch the lazy tab data in the background on mount so the first sidebar
  // click lands on already-loaded content instead of waiting on a fresh request.
  useEffect(() => {
    api.getAttendanceLogs().then(setAttendance).catch(() => {});
    loadRecordings();
    loadAvailability();
  }, []);

  // Revalidate the tab's data when it's opened. Existing data stays on screen
  // during the refresh (stale-while-revalidate), so there's no blank flash.
  useEffect(() => {
    if (activeTab === 'attendance') api.getAttendanceLogs().then(setAttendance).catch(() => {});
    if (activeTab === 'recordings') loadRecordings();
    if (activeTab === 'availability') loadAvailability();
  }, [activeTab]);

  const emptySessionForm = { course_id: '', student_id: '', start_time: '', end_time: '' };
  // Stored times are 'YYYY-MM-DD HH:MM[:SS]'; datetime-local wants 'YYYY-MM-DDTHH:MM'.
  const toInputDt = (v) => (v ? String(v).replace(' ', 'T').slice(0, 16) : '');

  const openNewSession = () => {
    setEditingSessionId(null);
    setSessionForm(emptySessionForm);
    setShowSessionForm(true);
  };

  const openEditSession = (s) => {
    setEditingSessionId(s.session_id);
    setSessionForm({
      course_id: s.course_id ? String(s.course_id) : '',
      student_id: s.student_id ? String(s.student_id) : '',
      start_time: toInputDt(s.start_time),
      end_time: toInputDt(s.end_time),
    });
    setShowSessionForm(true);
  };

  const closeSessionForm = () => {
    setShowSessionForm(false);
    setEditingSessionId(null);
    setSessionForm(emptySessionForm);
  };

  const handleCreateSession = async (e) => {
    e.preventDefault();
    try {
      if (editingSessionId) {
        await api.updateSession(editingSessionId, sessionForm);
        setMessage('Session updated!');
      } else {
        await api.createSession(sessionForm);
        setMessage('Session created!');
      }
      setShowSessionForm(false);
      setEditingSessionId(null);
      setSessionForm({ course_id: '', student_id: '', start_time: '', end_time: '' });
      const d = await api.portalData();
      setData(d);
    } catch (err) {
      setMessage(err.message);
    }
  };

  const handleJoinSession = async (session) => {
    try {
      const result = await api.joinSession(session.session_id);
      setActiveSession({ ...session, ...result });
      setSessionMinimized(false);
    } catch (err) {
      alert(err.message);
    }
  };

  const handleEndSession = async (session) => {
    if (!window.confirm('End this session for everyone? It will be marked completed.')) return;
    try {
      await api.endSession(session.session_id);
      setMessage('Session ended.');
      const d = await api.portalData();
      setData(d);
    } catch (err) {
      setMessage(err.message || 'Failed to end session');
    }
  };

  const handleCreateAvailability = async (e) => {
    e.preventDefault();
    try {
      await api.createAvailability(availForm);
      setMessage('Availability added!');
      setShowAvailForm(false);
      setAvailForm({ start_time: '', end_time: '', note: '' });
      loadAvailability();
    } catch (err) {
      setMessage(err.message || 'Failed to add availability');
    }
  };

  const handleDeleteSlot = async (slot) => {
    if (!window.confirm('Remove this availability slot?')) return;
    try {
      await api.deleteAvailability(slot.id);
      setAvailSlots((s) => s.filter((x) => x.id !== slot.id));
    } catch (err) {
      setMessage(err.message || 'Failed to remove slot');
    }
  };

  if (loading) return (
    <div className="portal-layout portal-tutor">
      <Sidebar activeTab={activeTab} onTabChange={setActiveTab} />
      <main className="portal-content"><MainSkeleton kpis={4} /></main>
    </div>
  );

  const courses = data?.courses || [];
  const students = data?.students || [];
  const sessions = data?.sessions || [];
  const teachingStats = data?.teaching_stats || { total_sessions: 0, total_hours: 0 };
  const uniqueStudents = [...new Set(students.map((s) => s.id))].length;
  // Session courses: the tutor's own courses plus courses their assigned
  // students are enrolled in (those allow private 1-on-1 sessions only).
  const sessionCourses = [...courses.map((c) => ({ id: c.id, name: c.name, own: true }))];
  for (const s of students) {
    if (s.course_id && !sessionCourses.some((c) => String(c.id) === String(s.course_id))) {
      sessionCourses.push({ id: s.course_id, name: s.course_name, own: false });
    }
  }
  const selectedCourseOwn = sessionCourses.find((c) => String(c.id) === String(sessionForm.course_id))?.own ?? true;
  const upcomingSessions = sessions.filter((s) => s.status === 'scheduled');

  const studentColumns = [
    { key: 'avatar', label: '', sortable: false, render: (r) => <div className="avatar-sm" style={{ backgroundColor: r.avatar_color }}>{r.name?.[0]}</div> },
    { key: 'name', label: 'Name', accessor: 'name' },
    { key: 'email', label: 'Email', accessor: 'email' },
    { key: 'course', label: 'Course', accessor: 'course_name', render: (r) => r.course_name || '-' },
    { key: 'progress', label: 'Progress', accessor: 'progress_percentage', render: (r) => (
      <div className="progress-bar-inline"><div className="progress-fill" style={{ width: `${r.progress_percentage || 0}%` }} /><span>{Math.round(r.progress_percentage || 0)}%</span></div>
    )},
    { key: 'grade', label: 'Grade', accessor: 'grade', render: (r) => r.grade || '-' },
    { key: 'status', label: 'Status', accessor: 'status', render: (r) => <span className={`status-dot status-${r.status}`}>{r.status}</span> },
  ];

  const attendanceColumns = [
    { key: 'course', label: 'Course', accessor: 'course_name' },
    { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => new Date(r.start_time).toLocaleDateString() },
    { key: 'status', label: 'Status', accessor: 'status', render: (r) => <span className={`status-badge status-${r.status}`}>{r.status}</span> },
    { key: 'actions', label: 'Actions', sortable: false, render: (r) => (
      r.status !== 'completed' && (
        <div style={{ display: 'flex', gap: '6px' }}>
          <button className="btn btn-sm btn-primary" onClick={() => handleJoinSession(r)}>{r.status === 'live' ? 'Join' : 'Start'}</button>
          {r.status === 'scheduled' && <button className="btn btn-sm btn-ghost" onClick={() => openEditSession(r)}>Edit</button>}
          {r.status === 'live' && <button className="btn btn-sm btn-danger" onClick={() => handleEndSession(r)}>End</button>}
        </div>
      )
    )},
  ];

  const formatMoney = (n) => fmtMoney(Math.round(n || 0), currency, 0);

  // Payout rate/type are configured per tutor by the admin (Settings → Users).
  const payoutInfo = data?.payout || { payout_rate: 0, payout_type: 'shift' };
  const payoutRate = payoutInfo.payout_rate || 0;
  const payoutType = payoutInfo.payout_type || 'shift';
  const payoutUnitLabel = ({
    shift: 'per hour, by shift', per_hour: 'per hour', per_session: 'per session', per_course: 'per course', monthly: 'per month',
  })[payoutType] || payoutType;

  // This month's pay comes from the server, computed by the very same code the
  // admin's payroll screen pays from. Never recompute it here — a second
  // formula in the client is how a tutor and an admin end up with two different
  // numbers for the same month.
  const currentRun = data?.payout_current || null;
  const payoutPeriod = data?.payout_period || '';
  const monthPayout = currentRun ? currentRun.gross_amount : 0;
  const monthHours = currentRun ? currentRun.hours : 0;
  const monthShifts = currentRun ? currentRun.shifts || [] : [];
  const totalHours = Math.round(teachingStats.total_hours || 0);

  return (
    <div className="portal-layout portal-tutor">
      <Sidebar activeTab={activeTab} onTabChange={(tab) => { setStudentDetail(null); if (activeSession) setSessionMinimized(true); setActiveTab(tab); }} />
      <main className="portal-content">
        {activeSession && (
          <SessionDock
            session={activeSession}
            minimized={sessionMinimized}
            onExpand={() => setSessionMinimized(false)}
            onLeave={() => setActiveSession(null)}
          />
        )}
        {/* Hidden, not unmounted, while the session fills the page. */}
        <div style={{ display: activeSession && !sessionMinimized ? 'none' : 'contents' }}>
        {message && <div className="alert alert-info" onClick={() => setMessage('')}>{message}</div>}

        {activeTab === 'dashboard' && (
          <div className="portal-page">
            <h2>Welcome, {user?.name?.split(' ')[0]}!</h2>
            <div className="kpi-grid">
              <KPICard title="My Students" value={uniqueStudents} icon="users" color="#3B82F6" />
              <KPICard title="My Courses" value={courses.length} icon="book" color="#10B981" />
              <KPICard title="Sessions Completed" value={teachingStats.total_sessions} icon="video" color="#8B5CF6" />
              <KPICard title="Teaching Hours" value={`${totalHours}h`} icon="clock" color="#F59E0B" />
            </div>

            {upcomingSessions.length > 0 && (
              <div className="section">
                <h3>Upcoming Sessions</h3>
                <div className="card-grid">
                  {upcomingSessions.slice(0, 3).map((s) => (
                    <SessionCard key={s.session_id} session={s} onJoin={handleJoinSession} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'students' && !studentDetail && !studentDetailLoading && (
          <div className="portal-page">
            <h2>My Students</h2>
            <DataTable columns={studentColumns} data={students} onRowClick={openStudentDetail} />
          </div>
        )}

        {activeTab === 'students' && studentDetailLoading && (
          <div className="portal-page"><div className="spinner" /><p>Loading student…</p></div>
        )}

        {activeTab === 'students' && studentDetail && (
          <div className="portal-page">
            <button className="btn btn-ghost" onClick={() => setStudentDetail(null)} style={{ marginBottom: '1rem' }}>← Back to Students</button>

            <div className="page-header" style={{ alignItems: 'center', gap: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                <div
                  className="avatar"
                  style={{
                    width: '64px', height: '64px', fontSize: '24px',
                    backgroundColor: studentDetail.profile.avatar_color || '#4F46E5',
                    backgroundImage: studentDetail.profile.avatar_url ? `url(${studentDetail.profile.avatar_url})` : undefined,
                    backgroundSize: 'cover', backgroundPosition: 'center',
                    color: studentDetail.profile.avatar_url ? 'transparent' : '#fff',
                  }}
                >
                  {!studentDetail.profile.avatar_url && studentDetail.profile.name?.[0]}
                </div>
                <div>
                  <h2 style={{ margin: 0 }}>{studentDetail.profile.name}</h2>
                  <div style={{ color: 'var(--color-text-secondary)' }}>{studentDetail.profile.email}</div>
                  <span className={`status-badge status-${studentDetail.profile.status}`}>{studentDetail.profile.status}</span>
                </div>
              </div>
            </div>

            <div className="kpi-grid" style={{ marginTop: '1rem' }}>
              <KPICard title="Enrolled Courses" value={studentDetail.stats.enrolled_courses} icon="book" color="#3B82F6" />
              <KPICard title="Avg Progress" value={`${studentDetail.stats.avg_progress}%`} icon="percent" color="#10B981" />
              <KPICard title="Sessions" value={studentDetail.stats.total_sessions} icon="video" color="#8B5CF6" />
              <KPICard title="Sessions Attended" value={studentDetail.stats.sessions_attended} icon="check-circle" color="#F59E0B" />
            </div>

            <div className="section" style={{ marginTop: '1.5rem' }}>
              <h3>Enrolled Courses</h3>
              {studentDetail.enrollments.length === 0 ? <p style={{ color: 'var(--color-text-secondary)' }}>No enrollments.</p> : (
                <DataTable
                  columns={[
                    { key: 'course', label: 'Course', accessor: 'course_name' },
                    { key: 'category', label: 'Category', accessor: 'category' },
                    { key: 'tutor', label: 'Tutor', accessor: 'tutor_name' },
                    { key: 'progress', label: 'Progress', accessor: 'progress_percentage', render: (r) => `${Math.round(r.progress_percentage || 0)}%` },
                    { key: 'grade', label: 'Grade', accessor: 'grade', render: (r) => r.grade || '-' },
                    { key: 'status', label: 'Status', accessor: 'status', render: (r) => <span className={`status-badge status-${r.status}`}>{r.status}</span> },
                  ]}
                  data={studentDetail.enrollments}
                  searchable={false}
                />
              )}
            </div>

            <div className="section" style={{ marginTop: '1.5rem' }}>
              <h3>Sessions</h3>
              {studentDetail.sessions.length === 0 ? <p style={{ color: 'var(--color-text-secondary)' }}>No sessions.</p> : (
                <DataTable
                  columns={[
                    { key: 'course', label: 'Course', accessor: 'course_name' },
                    { key: 'tutor', label: 'Tutor', accessor: 'tutor_name' },
                    { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => new Date(r.start_time).toLocaleString() },
                    { key: 'status', label: 'Status', accessor: 'status', render: (r) => <span className={`status-badge status-${r.status}`}>{r.status}</span> },
                  ]}
                  data={studentDetail.sessions}
                  searchable={false}
                  pageSize={10}
                />
              )}
            </div>

            <div className="section" style={{ marginTop: '1.5rem' }}>
              <h3>Attendance</h3>
              {studentDetail.attendance.length === 0 ? <p style={{ color: 'var(--color-text-secondary)' }}>No attendance records.</p> : (
                <DataTable
                  columns={[
                    { key: 'course', label: 'Course', accessor: 'course_name' },
                    { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => r.start_time ? new Date(r.start_time).toLocaleDateString() : '-' },
                    { key: 'join', label: 'Joined', accessor: 'join_time', render: (r) => r.join_time ? new Date(r.join_time).toLocaleTimeString() : '-' },
                    { key: 'leave', label: 'Left', accessor: 'leave_time', render: (r) => r.leave_time ? new Date(r.leave_time).toLocaleTimeString() : '—' },
                    { key: 'duration', label: 'Duration', accessor: 'duration_minutes', render: (r) => r.duration_minutes ? `${r.duration_minutes} min` : '—' },
                  ]}
                  data={studentDetail.attendance}
                  searchable={false}
                  pageSize={10}
                />
              )}
            </div>
          </div>
        )}

        {activeTab === 'sessions' && (
          <div className="portal-page">
            <div className="page-header">
              <h2>Sessions</h2>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button className="btn btn-ghost" onClick={() => setShowScheduleCalendar(true)}>📅 View Schedules</button>
                <button className="btn btn-primary" onClick={openNewSession}>+ Schedule Session</button>
              </div>
            </div>

            {showSessionForm && (
              <div className="modal-overlay">
                <div className="modal">
                  <h3>{editingSessionId ? 'Edit Session' : 'Schedule New Session'}</h3>
                  <form onSubmit={handleCreateSession}>
                    <div className="form-group">
                      <label>Course</label>
                      <select value={sessionForm.course_id} onChange={(e) => setSessionForm({ ...sessionForm, course_id: e.target.value, student_id: '' })} required>
                        <option value="">Select course...</option>
                        {sessionCourses.map((c) => <option key={c.id} value={c.id}>{c.name}{c.own ? '' : ' (assigned student)'}</option>)}
                      </select>
                    </div>
                    <div className="form-group">
                      <label>Student</label>
                      <select value={sessionForm.student_id} onChange={(e) => setSessionForm({ ...sessionForm, student_id: e.target.value })} disabled={!sessionForm.course_id} required={!!sessionForm.course_id && !selectedCourseOwn}>
                        <option value="">{selectedCourseOwn || !sessionForm.course_id ? 'All Students (common session)' : 'Select student...'}</option>
                        {students.filter((s) => String(s.course_id) === String(sessionForm.course_id)).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.email})</option>)}
                      </select>
                      <small style={{ color: 'var(--color-text-secondary)' }}>{!sessionForm.course_id ? 'Select a course first to choose a student.' : selectedCourseOwn ? 'Pick a student for a private 1-on-1, or leave on "All" for everyone enrolled.' : 'This course belongs to another tutor, so pick your assigned student for a private 1-on-1.'}</small>
                    </div>
                    <div className="form-group">
                      <label>Start Time</label>
                      <input type="datetime-local" value={sessionForm.start_time} onChange={(e) => setSessionForm({ ...sessionForm, start_time: e.target.value })} required />
                    </div>
                    <div className="form-group">
                      <label>End Time</label>
                      <input type="datetime-local" value={sessionForm.end_time} onChange={(e) => setSessionForm({ ...sessionForm, end_time: e.target.value })} required />
                    </div>
                    <div className="form-actions">
                      <button type="button" className="btn btn-ghost" onClick={closeSessionForm}>Cancel</button>
                      <button type="submit" className="btn btn-primary">{editingSessionId ? 'Save' : 'Create'}</button>
                    </div>
                  </form>
                </div>
              </div>
            )}

            <div className="section">
              <h3>All Sessions</h3>
              <DataTable columns={attendanceColumns} data={sessions} searchable={false} />
            </div>

            {showScheduleCalendar && (
              <div className="modal-overlay">
                <div className="modal" style={{ maxWidth: '900px', width: '95%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                    <h3 style={{ margin: 0 }}>Schedules</h3>
                    <button type="button" className="btn btn-ghost" onClick={() => setShowScheduleCalendar(false)}>✕</button>
                  </div>
                  <Calendar sessions={sessions} onSessionClick={(s) => { setShowScheduleCalendar(false); handleJoinSession(s); }} />
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'availability' && (
          <div className="portal-page">
            <div className="page-header">
              <h2>My Availability</h2>
              <button className="btn btn-primary" onClick={() => setShowAvailForm(true)}>+ Add Slot</button>
            </div>
            <p style={{ color: 'var(--color-text-secondary)', marginTop: '-0.5rem' }}>
              Publish the times you're free. Students can book an open slot, which creates a 1-on-1 session you both can join.
            </p>

            {showAvailForm && (
              <div className="modal-overlay">
                <div className="modal">
                  <h3>Add Availability Slot</h3>
                  <form onSubmit={handleCreateAvailability}>
                    <div className="form-group">
                      <label>Start Time</label>
                      <input type="datetime-local" value={availForm.start_time} onChange={(e) => setAvailForm({ ...availForm, start_time: e.target.value })} required />
                    </div>
                    <div className="form-group">
                      <label>End Time</label>
                      <input type="datetime-local" value={availForm.end_time} onChange={(e) => setAvailForm({ ...availForm, end_time: e.target.value })} required />
                    </div>
                    <div className="form-group">
                      <label>Note (optional)</label>
                      <input type="text" maxLength={255} placeholder="e.g. Doubt-clearing, Algebra" value={availForm.note} onChange={(e) => setAvailForm({ ...availForm, note: e.target.value })} />
                    </div>
                    <div className="form-actions">
                      <button type="button" className="btn btn-ghost" onClick={() => setShowAvailForm(false)}>Cancel</button>
                      <button type="submit" className="btn btn-primary">Add</button>
                    </div>
                  </form>
                </div>
              </div>
            )}

            {availSlots.length === 0 ? (
              <p style={{ color: 'var(--color-text-secondary)' }}>No slots yet. Add one so students can book you.</p>
            ) : (
              <DataTable
                columns={[
                  { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => new Date(r.start_time).toLocaleDateString() },
                  { key: 'time', label: 'Time', accessor: 'start_time', render: (r) => `${new Date(r.start_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} – ${new Date(r.end_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` },
                  { key: 'note', label: 'Note', accessor: 'note', render: (r) => r.note || '—' },
                  { key: 'status', label: 'Status', accessor: 'status', render: (r) => <span className={`status-badge status-${r.status === 'open' ? 'active' : r.status === 'booked' ? 'live' : 'inactive'}`}>{r.status}</span> },
                  { key: 'booked_by', label: 'Booked By', accessor: 'student_name', render: (r) => r.student_name || '—' },
                  { key: 'actions', label: 'Actions', sortable: false, render: (r) => (
                    r.status === 'booked'
                      ? <button className="btn btn-sm btn-primary" onClick={() => handleJoinSession({ session_id: r.session_id, start_time: r.start_time, end_time: r.end_time })}>Join</button>
                      : <button className="btn btn-sm btn-danger" onClick={() => handleDeleteSlot(r)}>Remove</button>
                  )},
                ]}
                data={availSlots}
                searchable={false}
              />
            )}
          </div>
        )}

        {activeTab === 'attendance' && (
          <div className="portal-page">
            <h2>Attendance Records</h2>
            {attendance.length === 0 ? (
              <p style={{ color: 'var(--color-text-secondary)' }}>No attendance recorded yet. Records appear once students join your sessions.</p>
            ) : (
              <DataTable
                columns={[
                  { key: 'student', label: 'Student', accessor: 'student_name', render: (r) => (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div className="avatar-sm" style={{ backgroundColor: r.avatar_color }}>{r.student_name?.[0]}</div>
                      {r.student_name}
                    </div>
                  )},
                  { key: 'course', label: 'Course', accessor: 'course_name' },
                  { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => r.start_time ? new Date(r.start_time).toLocaleDateString() : '-' },
                  { key: 'join', label: 'Joined', accessor: 'join_time', render: (r) => r.join_time ? new Date(r.join_time).toLocaleTimeString() : '-' },
                  { key: 'leave', label: 'Left', accessor: 'leave_time', render: (r) => r.leave_time ? new Date(r.leave_time).toLocaleTimeString() : '—' },
                  { key: 'duration', label: 'Duration', accessor: 'duration_minutes', render: (r) => r.duration_minutes ? `${r.duration_minutes} min` : '—' },
                ]}
                data={attendance}
                searchable={true}
              />
            )}
          </div>
        )}

        {activeTab === 'payouts' && (
          <div className="portal-page">
            <h2>Payouts & Earnings</h2>
            <div className="kpi-grid">
              <KPICard title="Paid Hours" value={`${monthHours.toFixed(2)}h`} subtitle="this month" icon="clock" color="#3B82F6" />
              <KPICard title="Payout Basis" value={payoutType === 'shift' ? 'Shift-wise' : formatMoney(payoutRate)} subtitle={payoutUnitLabel} icon="rupee" color="#10B981" />
              <KPICard title="Earned This Month" value={formatMoney(monthPayout)} subtitle={payoutPeriod} icon="rupee" color="#F59E0B" />
              <KPICard
                title="Payment"
                value={currentRun?.paid ? 'Paid' : 'Pending'}
                subtitle={currentRun?.paid ? formatMoney(currentRun.paid_amount) : undefined}
                icon="check-circle"
                color={currentRun?.paid ? '#8B5CF6' : '#F59E0B'}
              />
            </div>

            {monthShifts.some((sh) => sh.hours > 0) && (
              <div className="section">
                <h3>This Month by Shift</h3>
                <DataTable
                  columns={[
                    { key: 'shift', label: 'Shift', accessor: (r) => `${r.label} · ${r.from}–${r.to}` },
                    { key: 'hours', label: 'Hours', accessor: (r) => `${r.hours.toFixed(2)} h` },
                    { key: 'rate', label: 'Rate / hr', accessor: (r) => formatMoney(r.rate) },
                    { key: 'amount', label: 'Amount', accessor: (r) => formatMoney(r.amount) },
                  ]}
                  data={monthShifts.filter((sh) => sh.hours > 0)}
                  searchable={false}
                />
              </div>
            )}

            <div className="section">
              <h3>Session History</h3>
              <DataTable
                columns={[
                  { key: 'course', label: 'Course', accessor: 'course_name' },
                  { key: 'date', label: 'Date', accessor: 'start_time', render: (r) => new Date(r.start_time).toLocaleDateString() },
                  { key: 'duration', label: 'Duration', accessor: (r) => {
                    const start = new Date(r.start_time);
                    const end = new Date(r.end_time);
                    return `${Math.round((end - start) / 60000)} min`;
                  }},
                  { key: 'conducted', label: 'Counted', accessor: (r) => (r.conducted || r.status === 'completed' ? 'Yes' : 'No') },
                ]}
                data={sessions.filter((s) => s.conducted || s.status === 'completed')}
                searchable={false}
              />
            </div>
          </div>
        )}

        {activeTab === 'recordings' && (
          <div className="portal-page">
            <div className="page-header">
              <h2>Recordings</h2>
              <button className="btn btn-ghost" onClick={loadRecordings}>↻ Refresh</button>
            </div>
            {recordings.length === 0 ? (
              <p style={{ color: 'var(--color-text-secondary)' }}>
                No recordings yet. Click the ⏺ Record button during a LiveKit session to capture and save one here.
              </p>
            ) : (
              <DataTable
                columns={[
                  { key: 'course', label: 'Course', accessor: 'course_name' },
                  { key: 'date', label: 'Recorded', accessor: 'creation_date', render: (r) => r.creation_date ? new Date(r.creation_date).toLocaleString() : '-' },
                  { key: 'file', label: 'File', sortable: false, render: (r) => (
                    r.file_exists === false
                      ? <span className="status-badge status-inactive" title="The recording file is missing on the server">Missing</span>
                      : <span className="status-badge status-active">Available</span>
                  )},
                  { key: 'actions', label: 'Actions', sortable: false, render: (r) => (
                    <div style={{ display: 'flex', gap: '8px' }}>
                      {r.file_exists === false ? (
                        <span style={{ color: 'var(--color-text-secondary)', fontSize: '0.85em', alignSelf: 'center' }}>File unavailable</span>
                      ) : (
                        <>
                          <button className="btn btn-sm btn-primary" onClick={() => setPlayUrl(r)}>▶ Play</button>
                          <a className="btn btn-sm btn-ghost" href={r.playback_url} download={recordingFileName(r)}>⬇ Download</a>
                        </>
                      )}
                      <button className="btn btn-sm btn-danger" onClick={() => deleteRecording(r.record_id)}>🗑 Delete</button>
                    </div>
                  )},
                ]}
                data={recordings}
                searchable={false}
                rowId={(r) => r.record_id}
              />
            )}

            {playUrl && (
              <div className="modal-overlay">
                <div className="modal" style={{ maxWidth: '860px', width: '100%' }}>
                  <div className="page-header" style={{ alignItems: 'center' }}>
                    <h3 style={{ margin: 0 }}>Recording</h3>
                    <button className="btn btn-ghost" onClick={() => setPlayUrl(null)}>✕ Close</button>
                  </div>
                  <video src={playUrl.playback_url} controls autoPlay style={{ width: '100%', borderRadius: '8px', background: '#000' }} />
                  <div style={{ marginTop: '0.75rem', textAlign: 'right' }}>
                    <a className="btn btn-ghost" href={playUrl.playback_url} download={recordingFileName(playUrl)}>⬇ Download</a>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'meetings' && <MeetingsManager onMessage={setMessage} defaultHost={{ name: user?.name, email: user?.email }} />}

        {activeTab === 'profile' && <TutorMyProfile />}
        </div>
      </main>
    </div>
  );
}
