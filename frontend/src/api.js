const API = '/api';

async function request(path, options = {}) {
  const config = {
    credentials: 'include',
    headers: {},
    ...options,
  };

  if (options.body && !(options.body instanceof FormData)) {
    config.headers['Content-Type'] = 'application/json';
    config.body = JSON.stringify(options.body);
  }

  const res = await fetch(`${API}${path}`, config);
  // A proxy/host error page comes back as HTML; report the status instead of
  // a cryptic "Unexpected token '<'" JSON parse error.
  let data;
  try { data = await res.json(); } catch { throw new Error(`Server returned an unexpected response (HTTP ${res.status}). Please try again.`); }
  // Session gone server-side: let AuthContext drop the cached user so the app
  // returns to the login screen instead of rendering "Not authenticated" errors.
  if (res.status === 401 && path !== '/auth/login') window.dispatchEvent(new Event('auth:expired'));
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`);
  return data;
}

// Fired after a session is joined, left or ended, so session lists refresh.
export const SESSIONS_CHANGED = 'sessions:changed';
function notifySessionsChanged(result) {
  window.dispatchEvent(new Event(SESSIONS_CHANGED));
  return result;
}

export const api = {
  // Health — returns { database: 'connected' | 'disconnected', ... } even when
  // the DB is down (resolves rather than throwing).
  health: async () => {
    try {
      const res = await fetch(`${API}/health`, { credentials: 'include' });
      return await res.json();
    } catch (err) {
      return { status: 'error', database: 'disconnected', error: err.message };
    }
  },

  // Auth
  login: (email, password) => request('/auth/login', { method: 'POST', body: { email, password } }),
  logout: () => request('/auth/logout', { method: 'POST' }),
  getSession: () => request('/auth/session'),

  // Data
  bootstrap: () => request('/bootstrap'),
  portalData: () => request('/portal-data'),
  reports: () => request('/reports'),
  health: () => request('/health'),

  // Seed
  seedTutors: (dryRun) => request('/seed/tutors', { method: 'POST', body: { dry_run: !!dryRun } }),
  seedTeams: (dryRun, password) => request('/seed/teams', { method: 'POST', body: { dry_run: !!dryRun, password } }),

  // Users
  getUsers: () => request('/users'),
  createUser: (data) => request('/users', { method: 'POST', body: data }),
  updateUser: (data) => request('/users', { method: 'PUT', body: data }),
  inviteUser: (id) => request('/users/invite', { method: 'POST', body: { user_id: id } }),
  inviteAllStudents: () => request('/users/invite-all', { method: 'POST', body: { role: 'student' } }),
  inviteAllStatus: () => request('/users/invite-all/status'),
  deleteUser: (id) => request(`/users?id=${id}`, { method: 'DELETE' }),
  permanentDeleteUser: (id) => request(`/users?id=${id}&permanent=true`, { method: 'DELETE' }),
  blacklistUser: (id, reason) => request(`/users/${id}/blacklist`, { method: 'POST', body: { reason } }),
  unblacklistUser: (id) => request(`/users/${id}/unblacklist`, { method: 'POST' }),

  // Courses
  getCourses: () => request('/courses'),
  createCourse: (data) => request('/courses', { method: 'POST', body: data }),
  updateCourse: (data) => request('/courses', { method: 'PUT', body: data }),
  deleteCourse: (id) => request(`/courses?id=${id}`, { method: 'DELETE' }),
  permanentDeleteCourse: (id) => request(`/courses?id=${id}&permanent=true`, { method: 'DELETE' }),

  // Categories
  getCategories: () => request('/categories'),
  createCategory: (name) => request('/categories', { method: 'POST', body: { name } }),
  updateCategory: (id, name) => request('/categories', { method: 'PUT', body: { id, name } }),
  deleteCategory: (id) => request(`/categories?id=${id}`, { method: 'DELETE' }),

  // Course Materials
  getCourseMaterials: (courseId) => request(`/course-materials?course_id=${courseId}`),
  createCourseMaterial: (formData) => request('/course-materials', { method: 'POST', body: formData }),
  updateCourseMaterial: (data) => request('/course-materials', { method: 'PUT', body: data }),
  deleteCourseMaterial: (id) => request(`/course-materials?id=${id}`, { method: 'DELETE' }),
  getMaterialManagers: (courseId) => request(`/course-material-managers?course_id=${courseId}`),
  assignMaterialManager: (courseId, userId) => request('/course-material-managers', { method: 'POST', body: { course_id: courseId, user_id: userId } }),
  unassignMaterialManager: (courseId, userId) => request(`/course-material-managers?course_id=${courseId}&user_id=${userId}`, { method: 'DELETE' }),

  // Enrollments
  getEnrollments: () => request('/enrollments'),
  createEnrollment: (data) => request('/enrollments', { method: 'POST', body: data }),
  updateEnrollment: (data) => request('/enrollments', { method: 'PUT', body: data }),
  deleteEnrollment: (id) => request(`/enrollments?id=${id}`, { method: 'DELETE' }),
  permanentDeleteEnrollment: (id) => request(`/enrollments?id=${id}&permanent=true`, { method: 'DELETE' }),

  // Students & Tutors
  getStudents: () => request('/students'),
  getStudentDetail: (id) => request(`/students/${id}`),
  getTutors: () => request('/tutors'),

  // Sessions
  getSessions: () => request('/sessions'),
  createSession: (data) => request('/sessions', { method: 'POST', body: data }),
  updateSession: (id, data) => request(`/sessions/${id}`, { method: 'PUT', body: data }),
  deleteSession: (id) => request(`/sessions?id=${id}`, { method: 'DELETE' }),
  // join/leave/end change a session's status; lists listen for this event to refresh.
  joinSession: (sessionId) => request('/join-session', { method: 'POST', body: { session_id: sessionId } }).then(notifySessionsChanged),
  leaveSession: (sessionId) => request('/leave-session', { method: 'POST', body: { session_id: sessionId } }).then(notifySessionsChanged),
  endSession: (sessionId) => request('/end-session', { method: 'POST', body: { session_id: sessionId } }).then(notifySessionsChanged),

  // Tutor availability & student booking
  getAvailabilityTutors: () => request('/availability/tutors'),
  getAvailability: (tutorId) => request(tutorId ? `/availability?tutor_id=${tutorId}` : '/availability'),
  createAvailability: (data) => request('/availability', { method: 'POST', body: data }),
  updateAvailability: (id, data) => request(`/availability?id=${id}`, { method: 'PUT', body: data }),
  deleteAvailability: (id) => request(`/availability?id=${id}`, { method: 'DELETE' }),
  bookSlot: (slotId) => request('/book-slot', { method: 'POST', body: { slot_id: slotId } }),
  getMyBookings: () => request('/my-bookings'),

  // Signaling (WebRTC)
  sendSignal: (data) => request('/signaling', { method: 'POST', body: data }),
  pollSignals: (sessionId, lastId = 0) => request(`/signaling?session_id=${sessionId}&last_id=${lastId}`),
  getIceServers: () => request('/ice-servers'),
  getZoomClass: (sessionId) => request(`/sessions/${sessionId}/zoom-class`, { method: 'POST' }),

  // Temporary meetings (link, optional 5-digit passcode, no account)
  createMeeting: (data) => request('/meetings', { method: 'POST', body: data }),
  getMeetings: () => request('/meetings'),
  endMeeting: (id) => request(`/meetings?id=${id}`, { method: 'DELETE' }),
  deleteMeeting: (id) => request(`/meetings?id=${id}&permanent=true`, { method: 'DELETE' }),
  getMeetingInfo: (code) => request(`/meetings/info?code=${encodeURIComponent(code)}`),
  getMeetingToken: (code, passcode, name) => request('/meetings/token', { method: 'POST', body: { code, passcode, name } }),

  // LiveKit (large webinar sessions)
  getLiveKitToken: (sessionId, fresh = false) => request(`/livekit/token?session_id=${sessionId}${fresh ? '&fresh=1' : ''}`),
  getLiveKitLobby: (sessionId) => request(`/livekit/lobby?session_id=${sessionId}`),
  decideLiveKitLobby: (data) => request('/livekit/lobby/decide', { method: 'POST', body: data }),
  livekitUpdatePermission: (data) => request('/livekit/update-permission', { method: 'POST', body: data }),
  livekitMuteParticipant: (data) => request('/livekit/mute-participant', { method: 'POST', body: data }),
  getLiveKitUsage: () => request('/livekit/usage'),
  resetLiveKitUsage: () => request('/livekit/usage/reset', { method: 'POST' }),

  // Session recording — uploads a .webm to backend/uploads/recordings/
  uploadRecording: (sessionId, blob) => {
    const fd = new FormData();
    fd.append('session_id', sessionId);
    fd.append('recording', blob, `session-${sessionId}.webm`);
    return request('/upload-recording', { method: 'POST', body: fd });
  },

  // Attendance & Records
  getAttendanceLogs: (sessionId) => request(sessionId ? `/attendance-logs?session_id=${sessionId}` : '/attendance-logs'),
  getMeetingRecords: () => request('/meeting-records'),
  deleteMeetingRecord: (id) => request(`/meeting-records?id=${id}`, { method: 'DELETE' }),

  // Staff attendance (work-attendance clock-in for staff; admin management)
  getStaffAttendance: ({ user_id = '', period = '' } = {}) => {
    const params = new URLSearchParams();
    if (user_id) params.set('user_id', String(user_id));
    if (period) params.set('period', period);
    const qs = params.toString();
    return request(`/staff-attendance${qs ? `?${qs}` : ''}`);
  },
  clockAttendance: () => request('/staff-attendance/clock', { method: 'POST' }),
  saveStaffAttendance: (data) => request('/staff-attendance', { method: 'POST', body: data }),
  deleteStaffAttendance: (id) => request(`/staff-attendance?id=${id}`, { method: 'DELETE' }),

  // Salary / Payroll (superadmin) — pay is per hour at the rate of the shift
  // the work fell in; see SHIFTS in backend/server.js.
  getShiftRates: (userId) => request(`/shift-rates${userId ? `?user_id=${userId}` : ''}`),
  getPayroll: (period) => request(period ? `/payroll?period=${period}` : '/payroll'),
  payPayroll: (data) => request('/payroll/pay', { method: 'POST', body: data }),
  unpayPayroll: (period, userId) => request('/payroll/unpay', { method: 'POST', body: { period, user_id: userId } }),
  getPayrollHistory: ({ user_id = '' } = {}) => request(`/payroll/history${user_id ? `?user_id=${user_id}` : ''}`),
  getPayrollMonthly: (months = 12) => request(`/payroll/monthly?months=${months}`),

  // Settings
  clearData: (target) => request('/clear-data', { method: 'POST', body: { target } }),

  // Download a SQL backup (returns a Blob + suggested filename).
  exportDb: async () => {
    const res = await fetch(`${API}/export-sql`, { credentials: 'include' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Export failed: ${res.status}`);
    }
    const blob = await res.blob();
    const dispo = res.headers.get('Content-Disposition') || '';
    const m = dispo.match(/filename="?([^"]+)"?/);
    return { blob, filename: m ? m[1] : 'tijuspro-backup.sql' };
  },

  // Import a .sql backup, replacing the current database
  importDb: (file) => {
    const fd = new FormData();
    fd.append('database', file);
    return request('/import-db', { method: 'POST', body: fd });
  },

  // Test Call
  createTestCall: () => request('/test-call', { method: 'POST' }),

  // Profile
  uploadAvatar: (file) => {
    const fd = new FormData();
    fd.append('avatar', file);
    return request('/profile/avatar', { method: 'POST', body: fd });
  },
  removeAvatar: () => request('/profile/avatar', { method: 'DELETE' }),
  // Tutor → My Profile: their tutor application (/register) details
  getMyProfileDetails: () => request('/profile/details'),
  saveMyProfileDetails: (data) => request('/profile/details', { method: 'PUT', body: data }),
  uploadMyProfileFiles: (formData) => request('/profile/details/files', { method: 'POST', body: formData }),
  myProfileFileUrl: (kind) => `${API}/profile/details/file/${kind}`,

  // App Settings
  getAppSettings: () => request('/app-settings'),
  saveAppSettings: (data) => request('/app-settings', { method: 'PUT', body: data }),
  saveVideoSettings: (data) => request('/video-settings', { method: 'PUT', body: data }),
  getZoomStatus: () => request('/zoom-status'),
  saveZoomSdkSettings: (data) => request('/zoom-sdk-settings', { method: 'PUT', body: data }),
  getZoomUsers: () => request('/zoom/users'),
  createZoomUser: (data) => request('/zoom/users', { method: 'POST', body: data }),
  getZoomContacts: () => request('/zoom/contacts'),
  getZoomContactsCount: () => request('/zoom/contacts/count'),
  getZoomContactsPending: () => request('/zoom/contacts/pending'),
  getZoomContactSessions: (key) => request(`/zoom/contacts/sessions?key=${encodeURIComponent(key)}`),
  startZoomContactsSync: () => request('/zoom/contacts/sync', { method: 'POST' }),
  getZoomContactsSync: () => request('/zoom/contacts/sync'),
  getZoomRecordings: (from, to) => request(`/zoom/recordings?from=${from}&to=${to}`),
  getZoomMeetings: (user, type) => request(`/zoom/meetings?user=${encodeURIComponent(user)}&type=${type}`),
  getZoomMeeting: (id) => request(`/zoom/meetings/${id}`),
  getZoomMeetingSummary: (id, { past, instance } = {}) => request(`/zoom/meetings/${id}/summary?past=${past ? 1 : 0}${instance ? `&instance=${encodeURIComponent(instance)}` : ''}`),
  createZoomMeeting: (data) => request('/zoom/meetings', { method: 'POST', body: data }),
  updateZoomMeeting: (id, data) => request(`/zoom/meetings/${id}`, { method: 'PUT', body: data }),
  deleteZoomMeeting: (id) => request(`/zoom/meetings/${id}`, { method: 'DELETE' }),
  getLiveKitStatus: () => request('/livekit/status'),
  removeLiveKitServer: () => request('/livekit/server', { method: 'DELETE' }),

  // HubSpot CRM
  saveHubspotSettings: (data) => request('/hubspot-settings', { method: 'PUT', body: data }),
  getHubspotStatus: () => request('/hubspot-status'),
  getHubspotContacts: ({ after = '', q = '' } = {}) => {
    const params = new URLSearchParams();
    if (after) params.set('after', after);
    if (q) params.set('q', q);
    const qs = params.toString();
    return request(`/hubspot/contacts${qs ? `?${qs}` : ''}`);
  },

  // Kajabi (Contacts)
  saveKajabiSettings: (data) => request('/kajabi-settings', { method: 'PUT', body: data }),
  getKajabiStatus: () => request('/kajabi-status'),
  getKajabiContacts: ({ page = 1, q = '' } = {}) => {
    const params = new URLSearchParams();
    if (page) params.set('page', String(page));
    if (q) params.set('q', q);
    const qs = params.toString();
    return request(`/kajabi/contacts${qs ? `?${qs}` : ''}`);
  },
  getKajabiOffers: (refresh = false) => request(`/kajabi/offers${refresh ? '?refresh=1' : ''}`),
  getKajabiContact: (id) => request(`/kajabi/contacts/${encodeURIComponent(id)}`),

  // Public support request (login page) → emailed to tech support
  sendSupportRequest: (data) => request('/public/support', { method: 'POST', body: data }),

  // Contact enrollment intimations (notifies managers & advisors)
  createContactEnrollment: (contact) => request('/contact-enrollments', { method: 'POST', body: contact }),
  getContactEnrollments: () => request('/contact-enrollments'),

  // Tutor applications (public /register form + superadmin review)
  submitTutorApplication: (formData) => request('/public/tutor-applications', { method: 'POST', body: formData }),
  getTutorApplications: () => request('/tutor-applications'),
  updateTutorApplication: (id, data) => request(`/tutor-applications/${id}`, { method: 'PUT', body: data }),
  uploadTutorApplicationFile: (id, kind, file) => {
    const fd = new FormData();
    fd.append(kind, file);
    return request(`/tutor-applications/${id}/files`, { method: 'POST', body: fd });
  },
  deleteTutorApplication: (id) => request(`/tutor-applications/${id}`, { method: 'DELETE' }),
  makeTutorFromApplication: (id) => request(`/tutor-applications/${id}/make-tutor`, { method: 'POST' }),
  getTutorDetail: (id) => request(`/tutors/${id}`),
  tutorApplicationFileUrl: (id, kind) => `${API}/tutor-applications/${id}/file/${kind}`,

  // Support tickets (student → advisor → manager → superadmin)
  getTickets: () => request('/tickets'),
  getTicketCount: () => request('/tickets/count'),
  createTicket: (data) => request('/tickets', { method: 'POST', body: data }),
  getTicketThread: (id) => request(`/tickets/thread?id=${id}`),
  replyTicket: (ticketId, message) => request('/tickets/reply', { method: 'POST', body: { ticket_id: ticketId, message } }),
  escalateTicket: (ticketId, note) => request('/tickets/escalate', { method: 'POST', body: { ticket_id: ticketId, note } }),
  setTicketStatus: (ticketId, status) => request('/tickets/status', { method: 'POST', body: { ticket_id: ticketId, status } }),

  // Teams, assignment & ratings
  getTeams: () => request('/teams'),
  getTeamDetail: (id) => request(`/teams/${id}/detail`),
  createTeam: (data) => request('/teams', { method: 'POST', body: data }),
  updateTeam: (data) => request('/teams', { method: 'PUT', body: data }),
  deleteTeam: (id) => request(`/teams?id=${id}`, { method: 'DELETE' }),
  getPackages: () => request('/packages'),
  createPackage: (data) => request('/packages', { method: 'POST', body: data }),
  updatePackage: (data) => request('/packages', { method: 'PUT', body: data }),
  deletePackage: (id) => request(`/packages?id=${id}`, { method: 'DELETE' }),
  assignStudent: (data) => request('/assignments', { method: 'POST', body: data }),
  getStudentTutors: (id) => request(`/students/${id}/tutors`),
  addStudentTutor: (data) => request('/student-tutors', { method: 'POST', body: data }),
  removeStudentTutor: (id) => request(`/student-tutors?id=${id}`, { method: 'DELETE' }),
  getMyTeam: () => request('/my-team'),
  submitRating: (data) => request('/ratings', { method: 'POST', body: data }),
  getRatings: () => request('/ratings'),

  // SMTP Settings
  getSmtpSettings: () => request('/smtp-settings'),
  saveSmtpSettings: (data) => request('/smtp-settings', { method: 'POST', body: data }),
  testSmtp: (to) => request('/smtp-test', { method: 'POST', body: { to } }),

  // Password reset
  requestPasswordReset: (email) => request('/request-password-reset', { method: 'POST', body: { email } }),
  resetPassword: (token, password) => request('/reset-password', { method: 'POST', body: { token, password } }),
};
