/**
 * WFP On-Call Schedule Viewer
 * Main application logic using Alpine.js
 */

/** Fixed 10-color palette for doctor assignments */
const DOCTOR_COLORS = [
    '#2563EB', '#DC2626', '#059669', '#D97706', '#7C3AED',
    '#DB2777', '#0891B2', '#65A30D', '#EA580C', '#4F46E5'
];

const FALLBACK_COLOR = '#6B7280'; // gray-500

/**
 * clinicDoctor value meaning "the weekend on-call doctor staffs Saturday
 * clinic" (2027+ format). Mirrors js/clinic-helpers.mjs and the Python
 * config.CLINIC_ON_CALL_MARKER; app.js is a classic script, so the two
 * helpers are repeated here rather than imported.
 */
const CLINIC_ON_CALL = 'On-Call';

function isClinicOnCall(value) {
    return typeof value === 'string'
        && value.trim().toLowerCase() === CLINIC_ON_CALL.toLowerCase();
}

/** Doctor staffing a day's Saturday clinic (call doctor under on-call format). */
function clinicDoctorFor(entry) {
    if (!entry) return '';
    return isClinicOnCall(entry.clinicDoctor)
        ? (entry.callDoctor || '')
        : (entry.clinicDoctor || '');
}

/** Clinic timezone for "today" calculation */
const CLINIC_TIMEZONE = 'America/Chicago';

/**
 * Get today's date as ISO string in the clinic's timezone.
 * Uses Intl.DateTimeFormat to avoid local timezone issues.
 */
function getClinicToday() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: CLINIC_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(now);

    const y = parts.find(p => p.type === 'year').value;
    const m = parts.find(p => p.type === 'month').value;
    const d = parts.find(p => p.type === 'day').value;
    return `${y}-${m}-${d}`;
}

/**
 * Get the next Saturday (or today if today is Saturday) as ISO string.
 */
function getNextSaturday(todayISO) {
    const d = new Date(todayISO + 'T12:00:00');
    const dow = d.getDay();
    const daysUntilSat = dow === 6 ? 0 : (6 - dow);
    d.setDate(d.getDate() + daysUntilSat);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

/**
 * Get the first day of the month for a given ISO date.
 */
function startOfMonth(dateISO) {
    return dateISO.substring(0, 8) + '01';
}

/**
 * Months to draw: the current month through the published end date's month
 * (inclusive), at least 1 and at most 24.
 */
function calendarSpanMonths(todayISO, endISO) {
    if (!endISO) return 1;
    const monthIndex = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7));
    const span = monthIndex(endISO) - monthIndex(todayISO) + 1;
    return Math.min(Math.max(span, 1), 24);
}

/** Add n days to a Date and return a new Date. */
function addDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
}

/** Format a Date as YYYY-MM-DD in local time (matches scheduleData keys). */
function toISO(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * HTML-escape a string for safe insertion into innerHTML / insertAdjacentHTML.
 * Any schedule field rendered into a template-literal HTML string MUST pass
 * through this — admin writes are limited to 64 chars but otherwise arbitrary,
 * and a direct devtools write like `<img src=x onerror=...>` would otherwise
 * execute for every viewer. The server-side rule also requires doctor names
 * to match /doctors/{name}, but client-side escaping is the belt-and-braces
 * defense and costs nothing. Also covers `holiday` since admin-SDK-authored
 * holiday text isn't guaranteed to be HTML-safe either.
 */
function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[c]));
}

/**
 * Thrown when a tapped calendar cell cannot participate in a swap —
 * e.g. it's closed, unassigned, or has no published entry.
 * The tap handler catches this and shows a toast; it never surfaces to the user
 * as an unhandled rejection.
 */
class UnswappableTap extends Error {
    constructor(message) {
        super(message);
        this.name = 'UnswappableTap';
    }
}

/**
 * Detect whether dateStr is part of a same-doctor Fri/Sat/Sun weekend block.
 * Returns { dates: [isoFri, isoSat, isoSun], doctor } or null.
 *
 * Returns null (no block offered) when:
 *  - The date is not a Fri/Sat/Sun
 *  - Any of the three docs is missing from scheduleData
 *  - The callDoctor across the three days doesn't match
 *  - The Friday's callDoctor is empty/Closed (nothing to swap)
 */
function detectWeekendBlock(dateStr, scheduleData) {
    const d = new Date(dateStr + 'T12:00:00');
    const dow = d.getDay();               // 0=Sun..6=Sat
    if (dow !== 5 && dow !== 6 && dow !== 0) return null;

    // Find the Friday anchoring this block
    const friday = new Date(d);
    friday.setDate(d.getDate() - ((dow + 2) % 7));
    const isoFri = toISO(friday);
    const isoSat = toISO(addDays(friday, 1));
    const isoSun = toISO(addDays(friday, 2));

    const fri = scheduleData[isoFri];
    const sat = scheduleData[isoSat];
    const sun = scheduleData[isoSun];
    if (!fri || !sat || !sun) return null;

    const CLOSED_VALUES = ['', 'Closed'];
    if (CLOSED_VALUES.includes(fri.callDoctor)) return null;

    if (fri.callDoctor === sat.callDoctor && sat.callDoctor === sun.callDoctor) {
        return { dates: [isoFri, isoSat, isoSun], doctor: fri.callDoctor };
    }
    return null;
}

function app() {
    return {
        // --- Auth State ---
        authenticated: false,
        doctorName: '',
        doctors: [],
        doctorEmailMap: {},
        password: '',
        showPassword: false,
        loginError: '',
        loginLoading: false,

        // --- Admin Login Mode ---
        adminLoginMode: false,
        adminEmail: '',

        // --- Today Card ---
        todayData: null,
        scheduleMeta: null,
        nextSaturdayData: null,

        // --- Calendar ---
        calendar: null,
        scheduleData: {},
        cellHtmlCache: {},

        // --- Doctor Colors ---
        doctorClassMap: {},

        // --- Filter ---
        myCallsFilter: false,

        // --- ICS Download ---
        icsDownloading: false,

        // --- Practice Schedule (.xlsx) Download ---
        xlsxDownloading: false,

        // --- Admin Mode ---
        adminMode: false,

        // --- Staff Mode (shared read-only office account) ---
        staffMode: false,

        // --- Edit Mode (admin only) ---
        editMode: false,
        swapSelection: { a: null, b: null }, // { shiftType, dates, doctor }
        swapApplying: false,

        // --- Reassign Modal ---
        reassignModalVisible: false,
        reassignTargetDoctor: '',
        reassignApplying: false,

        // --- Edit provenance ---
        signedInEmail: '',   // captured from Firebase Auth user in onAuthChanged

        // --- Account verification (restored/new Firebase session) ---
        // A failed roster or role lookup (network hiccup) must never sign the
        // user out: keep the session, show authVerifyError with a Retry.
        doctorsLoaded: false,
        authVerifying: false,
        authVerifyError: '',
        _pendingAuthUser: null,
        // Bumped on every auth change. Compare numbers, not user objects:
        // Alpine returns a reactive proxy, so stored objects never === raw.
        _authSeq: 0,

        // --- Permanent Schedule History (admin only) ---
        historyModalVisible: false,
        historyLoading: false,
        historyArchives: [],
        selectedHistoryArchiveId: '',
        selectedHistoryChanges: [],
        historyError: '',
        changesExporting: false,

        // --- Holidays Modal ---
        holidaysModalVisible: false,
        holidaysLoading: false,
        holidaysError: '',
        holidayRows: [],
        holidaySections: [],

        // --- Shared Promise Modal (disambiguation + edit warnings) ---
        modalVisible: false,
        modalType: null,          // includes disambiguation, same-day-conflict, and past-date
        modalBlockInfo: null,     // { dates, doctor } for block-or-single
        modalConflicts: [],       // authoritative conflicts returned by the transaction
        _modalResolve: null,

        // --- Toast ---
        toastMessage: '',
        toastVisible: false,
        _toastTimer: null,

        // --- Live Listener ---
        _metaUnsub: null,
        _backupUnsub: null,

        // --- Config ---
        mockMode: false,

        // --- Lifecycle ---
        async init() {
            while (!window._dbReady) {
                await new Promise(r => setTimeout(r, 50));
            }
            await window._dbReady;

            if (window.db && window.db._mock) {
                this.mockMode = true;
            }

            try {
                await this._loadDoctors();
            } catch (e) {
                // Not fatal: the auth handler retries before deciding anything.
                console.error("[Schedule] Failed to load doctors:", e);
            }

            const alpine = this;
            window.db.onAuthChanged(async (user) => {
                if (!user) {
                    alpine._authSeq++;
                    alpine._pendingAuthUser = null;
                    alpine.authVerifyError = '';
                    alpine.authVerifying = false;
                    // Teardown live listener and edit state on sign-out
                    if (alpine._metaUnsub) { alpine._metaUnsub(); alpine._metaUnsub = null; }
                    if (alpine._backupUnsub) { alpine._backupUnsub(); alpine._backupUnsub = null; }
                    if (alpine.calendar) { alpine.calendar.destroy(); alpine.calendar = null; }
                    alpine.authenticated = false;
                    alpine.adminMode = false;
                    alpine.staffMode = false;
                    alpine.doctorName = '';
                    alpine.todayData = null;
                    alpine.scheduleMeta = null;
                    alpine.nextSaturdayData = null;
                    alpine.scheduleData = {};
                    alpine.cellHtmlCache = {};
                    alpine.myCallsFilter = false;
                    alpine.icsDownloading = false;
                    alpine.xlsxDownloading = false;
                    alpine.editMode = false;
                    alpine.swapSelection = { a: null, b: null };
                    alpine.reassignModalVisible = false;
                    alpine.reassignTargetDoctor = '';
                    alpine.reassignApplying = false;
                    alpine.signedInEmail = '';
                    alpine.historyModalVisible = false;
                    alpine.historyLoading = false;
                    alpine.historyArchives = [];
                    alpine.selectedHistoryArchiveId = '';
                    alpine.selectedHistoryChanges = [];
                    alpine.historyError = '';
                    alpine.changesExporting = false;
                    alpine.holidaysModalVisible = false;
                    alpine.holidayRows = [];
                    alpine.holidaySections = [];
                    document.body.classList.remove('edit-mode');
                    sessionStorage.removeItem('schedule_viewer_doctor');
                    return;
                }

                await alpine._resolveSignedInUser(user);
            });
        },

        // --- Doctors roster ---
        async _loadDoctors() {
            const docs = await window.db.getDoctors();
            this.doctors = docs;
            this.doctorEmailMap = Object.fromEntries(docs.map(d => [d.name, d.email]));
            this._buildDoctorColorMap(docs);
            this.doctorsLoaded = true;
        },

        /**
         * Run fn, retrying transient failures with a short backoff
         * (0.5 s, then 1.5 s). Rethrows the last error.
         */
        async _withRetry(fn, delays = [500, 1500]) {
            for (let attempt = 0; ; attempt++) {
                try {
                    return await fn();
                } catch (e) {
                    if (attempt >= delays.length) throw e;
                    await new Promise(r => setTimeout(r, delays[attempt]));
                }
            }
        },

        /**
         * Decide the role of a signed-in Firebase user (new sign-in or a
         * persisted session restored on page load). Sign out ONLY when the
         * roster, staff and admin lookups all succeeded and none matched; a
         * failed lookup keeps the session and offers Retry instead.
         */
        async _resolveSignedInUser(user) {
            const alpine = this;
            const seq = ++alpine._authSeq;
            alpine._pendingAuthUser = user;
            alpine.authVerifying = true;
            const email = user.email.toLowerCase();
            alpine.signedInEmail = user.email;   // for the edit-provenance stamp

            let doctorEntry, staffFlag, adminFlag;
            try {
                if (!alpine.doctorsLoaded) {
                    await alpine._withRetry(() => alpine._loadDoctors());
                }
                doctorEntry = alpine.doctors.find(d => d.email.toLowerCase() === email);
                staffFlag = await alpine._withRetry(() => window.db.isStaff(email));
                adminFlag = await alpine._withRetry(() => window.db.isAdmin(email));
            } catch (e) {
                if (seq !== alpine._authSeq) return;   // superseded
                console.error("[Schedule] Could not verify signed-in account:", e);
                alpine.authVerifying = false;
                alpine.authVerifyError = "Couldn't verify your account. "
                    + 'Check your connection, then tap Retry.';
                return;
            }
            if (seq !== alpine._authSeq) return;   // superseded
            alpine._pendingAuthUser = null;
            alpine.authVerifying = false;
            alpine.authVerifyError = '';

            if (staffFlag) {
                // Shared office staff account — read-only, depersonalized
                alpine.staffMode = true;
                alpine.adminMode = false;
                alpine.doctorName = '';
                alpine.authenticated = true;
                await alpine.loadStaffView();
            } else if (adminFlag && !doctorEntry) {
                // Admin-only account — no today cards, no My Calls, just edit calendar
                alpine.staffMode = false;
                alpine.adminMode = true;
                alpine.doctorName = '';
                alpine.authenticated = true;
                await alpine.loadAdminView();
            } else if (doctorEntry) {
                // Normal doctor account
                alpine.staffMode = false;
                alpine.adminMode = false;
                alpine.doctorName = doctorEntry.name;
                alpine.authenticated = true;
                sessionStorage.setItem('schedule_viewer_doctor', doctorEntry.name);
                alpine.loadTodayData().then(() => {
                    setTimeout(() => alpine.loadScheduleAndInitCalendar(), 0);
                });
            } else {
                // Every lookup succeeded and the email is not in /staff,
                // /admins, or /doctors — reject.
                await window.db.signOut();
                alpine.loginError = 'Account not recognized. Contact the administrator.';
            }
        },

        async retryAuthVerify() {
            if (this._pendingAuthUser) {
                await this._resolveSignedInUser(this._pendingAuthUser);
            }
        },

        async abandonAuthVerify() {
            this._authSeq++;
            this._pendingAuthUser = null;
            this.authVerifyError = '';
            await window.db.signOut();
        },

        // --- Doctor Color Map ---
        _buildDoctorColorMap(doctors) {
            this.doctorClassMap = {};
            const sorted = [...doctors].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            sorted.forEach((doc, i) => {
                this.doctorClassMap[doc.name] = `doc-color-${i}`;
            });

            // Inject dynamic <style> for doctor color classes
            let style = document.getElementById('doctor-color-styles');
            if (!style) {
                style = document.createElement('style');
                style.id = 'doctor-color-styles';
                document.head.appendChild(style);
            }
            const rules = sorted.map((_, i) => {
                const color = DOCTOR_COLORS[i % DOCTOR_COLORS.length];
                return `.doc-color-${i} { --doc-color: ${color}; }`;
            }).join('\n');
            style.textContent = rules;
        },

        getDoctorColorClass(name) {
            return this.doctorClassMap[name] || '';
        },

        getDoctorColor(name) {
            const cls = this.doctorClassMap[name];
            if (!cls) return FALLBACK_COLOR;
            const idx = parseInt(cls.replace('doc-color-', ''), 10);
            return DOCTOR_COLORS[idx % DOCTOR_COLORS.length] || FALLBACK_COLOR;
        },

        // --- Auth Methods ---
        async login() {
            this.loginError = '';
            this.loginLoading = true;

            try {
                let email;
                if (this.adminLoginMode) {
                    if (!this.adminEmail) {
                        this.loginError = 'Please enter your administrator email.';
                        return;
                    }
                    email = this.adminEmail.trim();
                } else {
                    if (!this.doctorName) {
                        this.loginError = 'Please select your name.';
                        return;
                    }
                    if (this.doctorName === '__STAFF__') {
                        // Map the dropdown sentinel to the shared staff account email.
                        // Read from the already-initialized db singleton (no dynamic
                        // import — would version-skew with index.html's static import).
                        email = window.db.STAFF_EMAIL;
                        if (!email) {
                            this.loginError = 'Staff login is not configured. Contact the administrator.';
                            return;
                        }
                    } else {
                        email = this.doctorEmailMap[this.doctorName];
                        if (!email) {
                            this.loginError = 'Doctor not found. Contact the administrator.';
                            return;
                        }
                    }
                }

                if (!this.password) {
                    this.loginError = 'Please enter the practice password.';
                    return;
                }

                await window.db.signIn(email, this.password);
                this.password = '';
                this.loginError = '';
            } catch (e) {
                const code = e.code || '';
                if (code === 'auth/invalid-credential' || code === 'auth/wrong-password') {
                    this.loginError = 'Incorrect password. Please try again.';
                } else if (code === 'auth/user-not-found') {
                    this.loginError = 'Account not found. Contact the administrator.';
                } else if (code === 'auth/too-many-requests') {
                    this.loginError = 'Too many attempts. Please wait and try again.';
                } else {
                    this.loginError = 'Login failed. Please try again.';
                }
                this.password = '';
            } finally {
                this.loginLoading = false;
            }
        },

        async logout() {
            if (this._metaUnsub) { this._metaUnsub(); this._metaUnsub = null; }
            if (this._backupUnsub) { this._backupUnsub(); this._backupUnsub = null; }
            this.editMode = false;
            this.swapSelection = { a: null, b: null };
            this.reassignModalVisible = false;
            this.reassignTargetDoctor = '';
            this.reassignApplying = false;
            this.signedInEmail = '';
            this.historyModalVisible = false;
            this.historyLoading = false;
            this.historyArchives = [];
            this.selectedHistoryArchiveId = '';
            this.selectedHistoryChanges = [];
            this.historyError = '';
            this.changesExporting = false;
            document.body.classList.remove('edit-mode');
            await window.db.signOut();
            this.password = '';
            this.doctorName = '';
            if (this.calendar) {
                this.calendar.destroy();
                this.calendar = null;
            }
            this.todayData = null;
            this.scheduleMeta = null;
            this.nextSaturdayData = null;
            this.scheduleData = {};
            this.cellHtmlCache = {};
            this.myCallsFilter = false;
            this.icsDownloading = false;
            this.xlsxDownloading = false;
            this.staffMode = false;
            this.adminMode = false;
        },

        // --- My Calls Filter ---
        toggleMyCallsFilter() {
            this.myCallsFilter = !this.myCallsFilter;
            this.applyFilter();
        },

        applyFilter() {
            const cells = document.querySelectorAll('.fc-daygrid-day');
            cells.forEach(cell => {
                const dateStr = cell.dataset.date;
                if (!dateStr || !this.myCallsFilter) {
                    cell.classList.remove('fc-day-filtered');
                    return;
                }
                const entry = this.scheduleData[dateStr];
                const isMyDay = entry && (
                    entry.callDoctor === this.doctorName ||
                    entry.backupDoctor === this.doctorName ||
                    entry.clinicDoctor === this.doctorName
                );
                cell.classList.toggle('fc-day-filtered', !isMyDay);
            });
        },

        // --- ICS Download ---
        _calendarDays(startISO, endISO) {
            const start = new Date(startISO + 'T12:00:00');
            const end = new Date(endISO + 'T12:00:00');
            return Math.round((end - start) / 86400000) + 1;
        },

        _expectedDocCount() {
            if (typeof this.scheduleMeta?.dayCount === 'number') {
                return this.scheduleMeta.dayCount;
            }
            return this._calendarDays(this.scheduleMeta.startDate, this.scheduleMeta.endDate);
        },

        async downloadMyICS() {
            if (!this.doctorName || !this.scheduleMeta || this.scheduleExpired) return;
            if (this.icsDownloading) return;

            this.icsDownloading = true;
            try {
                const requestedStart = this.scheduleMeta.startDate;
                const requestedEnd = this.scheduleMeta.endDate;

                let entries;
                let degradedFromServer = false;
                try {
                    entries = await window.db.getScheduleRangeFromServer(requestedStart, requestedEnd);
                } catch (e) {
                    const offline = e?.code === 'unavailable' ||
                        e?.code === 'failed-precondition' ||
                        (typeof navigator !== 'undefined' && navigator.onLine === false);
                    if (!offline) throw e;

                    entries = await window.db.getScheduleRange(requestedStart, requestedEnd);
                    degradedFromServer = true;
                }

                if (!entries || entries.length === 0) {
                    this.showToast(
                        degradedFromServer
                            ? 'Offline - no cached schedule available. Reconnect and try again.'
                            : 'No published schedule entries found. Try again in a moment.'
                    );
                    return;
                }

                const expectedDocs = this._expectedDocCount();
                const partial = entries.length < expectedDocs;
                const actualStart = entries[0].date;
                const actualEnd = entries[entries.length - 1].date;

                const { buildPersonalICS } = await import('./ics.js?v=2');
                const ics = buildPersonalICS(entries, this.doctorName);

                const safeName = this.doctorName.replace(/[^A-Za-z0-9_-]/g, '_');
                const partialTag = partial ? '_PARTIAL' : '';
                const filename = `WFP_OnCall_${safeName}_${actualStart}_to_${actualEnd}${partialTag}.ics`;

                const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);

                if (partial) {
                    const fmt = iso => new Date(iso + 'T12:00:00')
                        .toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                    this.showToast(
                        `Partial download (${fmt(actualStart)}-${fmt(actualEnd)} of ` +
                        `${fmt(requestedStart)}-${fmt(requestedEnd)}). ` +
                        'Reconnect and tap again for the full range.',
                        { duration: 8000 }
                    );
                } else {
                    this.showToast('Schedule downloaded. Open the file to add events to your calendar.');
                }
            } catch (e) {
                console.error('[ICS] Download failed:', e);
                this.showToast('Download failed. Please try again.');
            } finally {
                this.icsDownloading = false;
            }
        },

        /**
         * Download the whole published practice schedule as an Excel file
         * (all roles). Built at the moment of the click from a live server
         * read, so it always includes the latest swaps. Unlike the .ics
         * download there is no offline or partial fallback: a spreadsheet
         * that is missing days, or silently out of date, is worse than a
         * "try again" message.
         */
        async downloadPracticeXlsx() {
            if (this.xlsxDownloading) return;
            if (!this.scheduleMeta?.startDate || !this.scheduleMeta?.endDate
                    || this.scheduleExpired) {
                this.showToast('No published schedule to download.');
                return;
            }
            const offlineMessage =
                'You are offline. Connect to the internet and try again.';
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                this.showToast(offlineMessage);
                return;
            }

            this.xlsxDownloading = true;
            try {
                const { startDate, endDate } = this.scheduleMeta;
                let entries;
                try {
                    entries = await window.db.getScheduleRangeFromServer(
                        startDate, endDate);
                } catch (e) {
                    const offline = e?.code === 'unavailable'
                        || e?.code === 'failed-precondition';
                    if (!offline) throw e;
                    this.showToast(offlineMessage);
                    return;
                }

                const { validateCompleteSchedule } = await import(
                    './history-helpers.mjs?v=14'
                );
                const checked = validateCompleteSchedule(
                    entries, this.scheduleMeta, 'current');
                if (!checked.ok) {
                    this.showToast(checked.message, { duration: 8000 });
                    return;
                }

                let blob;
                try {
                    const { buildPracticeXlsx } = await import(
                        './xlsx-builder.mjs?v=1'
                    );
                    blob = await buildPracticeXlsx(
                        checked.entries, this.doctors, new Date());
                } catch (e) {
                    console.error('[XLSX] Build failed:', e);
                    this.showToast(
                        'Could not build the Excel file. Check your '
                        + 'connection and try again.',
                        { duration: 8000 });
                    return;
                }

                this._downloadBlob(
                    'WFP_Practice_Schedule_' + startDate + '_to_' + endDate
                        + '.xlsx',
                    blob);
                this.showToast('Practice schedule downloaded.');
            } catch (e) {
                console.error('[XLSX] Download failed:', e);
                this.showToast('Download failed. Please try again.');
            } finally {
                this.xlsxDownloading = false;
            }
        },

        // --- Today Card ---
        async loadTodayData() {
            try {
                this.scheduleMeta = await window.db.getScheduleMeta();

                const todayISO = this.mockMode ? "2026-07-08" : getClinicToday();
                this.todayData = await window.db.getTodaySchedule(todayISO);

                // Load next Saturday for clinic info
                const satISO = this.mockMode ? "2026-07-11" : getNextSaturday(todayISO);
                if (satISO !== todayISO) {
                    this.nextSaturdayData = await window.db.getTodaySchedule(satISO);
                } else {
                    this.nextSaturdayData = null; // Today IS Saturday, clinic info is in todayData
                }
            } catch (e) {
                console.error("[Schedule] Failed to load today data:", e);
            }
        },

        /** Formatted "today" for display */
        get todayDisplay() {
            if (!this.todayData) return '';
            const d = new Date(this.todayData.date + 'T12:00:00');
            return d.toLocaleDateString('en-US', {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
                year: 'numeric',
            });
        },

        /** Formatted "last updated" from scheduleMeta */
        get lastUpdated() {
            if (!this.scheduleMeta || !this.scheduleMeta.publishedAt) return '';
            const d = this.scheduleMeta.publishedAt;
            return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        },

        /** Today's ISO date string, timezone-aware */
        get todayISO() {
            return this.mockMode ? "2026-07-08" : getClinicToday();
        },

        /** Whether today is outside the published schedule range */
        get todayOutOfRange() {
            if (!this.scheduleMeta) return true;
            if (
                this.todayISO < this.scheduleMeta.startDate &&
                this.todayData?.date === this.todayISO
            ) {
                return false;
            }
            return this.todayISO < this.scheduleMeta.startDate || this.todayISO > this.scheduleMeta.endDate;
        },

        /** Whether the published schedule has expired (endDate is in the past) */
        get scheduleExpired() {
            if (!this.scheduleMeta) return false;
            return this.scheduleMeta.endDate < this.todayISO;
        },

        /** Whether the schedule hasn't started yet (startDate is in the future) */
        get scheduleNotStarted() {
            if (!this.scheduleMeta) return false;
            return !this.todayData && this.scheduleMeta.startDate > this.todayISO;
        },

        /** The Saturday entry shown on the secondary card (today or next). */
        get saturdayEntry() {
            if (this.todayData && this.todayData.day === 'Saturday') {
                return this.todayData;
            }
            return this.nextSaturdayData || null;
        },

        /** Clinic doctor text for the next Saturday (call doctor in 2027+ format) */
        get clinicSaturdayText() {
            return clinicDoctorFor(this.saturdayEntry);
        },

        /** True when the on-call doctor also staffs that Saturday's clinic */
        get saturdayClinicIsOnCall() {
            return isClinicOnCall(this.saturdayEntry?.clinicDoctor);
        },

        /** On-call doctor text for the next Saturday */
        get callSaturdayText() {
            if (this.todayData && this.todayData.day === 'Saturday') {
                return this.todayData.callDoctor || '';
            }
            if (this.nextSaturdayData) {
                return this.nextSaturdayData.callDoctor || '';
            }
            return '';
        },

        get clinicSaturdayDate() {
            if (this.todayData && this.todayData.day === 'Saturday') {
                return this.todayData.date;
            }
            if (this.nextSaturdayData) {
                return this.nextSaturdayData.date;
            }
            return '';
        },

        /** Formatted Saturday date for display */
        get saturdayDisplay() {
            const dateStr = this.clinicSaturdayDate;
            if (!dateStr) return '';
            const d = new Date(dateStr + 'T12:00:00');
            return d.toLocaleDateString('en-US', {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
                year: 'numeric',
            });
        },

        // --- Range Helper (shared between doctor and admin views) ---
        /**
         * Returns { rangeStart, rangeEnd } for fetching schedule docs.
         * Applies a weekend-block boundary fix: if the 1st of the current
         * month is Sat or Sun, rewinds rangeStart by 1–2 days so that
         * detectWeekendBlock() can see the full Fri/Sat/Sun triple for a
         * block that straddles the month boundary.
         */
        _computeHydrateRange() {
            const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();
            let calStart = startOfMonth(todayISO);

            // If the 1st falls on Sat (6) or Sun (0), rewind to include the
            // block's Friday so detectWeekendBlock gets all three docs.
            const calStartDow = new Date(calStart + 'T12:00:00').getDay();
            if (calStartDow === 6) {
                calStart = toISO(addDays(new Date(calStart + 'T12:00:00'), -1));
            } else if (calStartDow === 0) {
                calStart = toISO(addDays(new Date(calStart + 'T12:00:00'), -2));
            }

            return { rangeStart: calStart, rangeEnd: this.scheduleMeta.endDate };
        },

        // --- Calendar (Doctor View) ---
        async loadScheduleAndInitCalendar() {
            // Attach the meta listener on every early-return path so a doctor
            // tab that loads with no schedule (or an expired one) still picks
            // up a fresh publish without a manual reload. Symmetric with
            // loadAdminView's empty-state handling.
            if (!this.scheduleMeta) {
                this._attachMetaListener();
                return;
            }

            const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();

            // Don't init calendar if schedule is entirely in the past, but
            // still attach the listener — when a new schedule publishes and
            // bumps publishedAt, refreshSchedule() will re-fetch scheduleMeta,
            // see the new range, and hydrate the calendar.
            if (this.scheduleMeta.endDate < todayISO) {
                this._attachMetaListener();
                return;
            }

            const { rangeStart, rangeEnd } = this._computeHydrateRange();

            try {
                const entries = await window.db.getScheduleRange(rangeStart, rangeEnd);
                this.scheduleData = {};
                for (const entry of entries) {
                    this.scheduleData[entry.date] = entry;
                }
                this.buildCellHtmlCache();
                await this.initCalendar();
                this._attachMetaListener();
            } catch (e) {
                console.error("[Schedule] Failed to load schedule data:", e);
            }
        },

        // --- Calendar (Staff View) ---
        // Read-only depersonalized view: today card + Saturday card + calendar.
        // No My Calls filter, no .ics download, no edit affordances.
        async loadStaffView() {
            if (!window.db) await window._dbReady;
            try {
                this.scheduleMeta = await window.db.getScheduleMeta();
                const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();

                // No-schedule and expired-schedule paths: same as admin view —
                // attach the listener so a future publish wakes the tab.
                if (!this.scheduleMeta || this.scheduleMeta.endDate < todayISO) {
                    this._attachMetaListener();
                    return;
                }

                // Today card data — same Firestore lookups doctors use, no filter.
                const todayDataISO = this.mockMode ? "2026-07-08" : getClinicToday();
                this.todayData = await window.db.getTodaySchedule(todayDataISO);
                const satISO = this.mockMode ? "2026-07-11" : getNextSaturday(todayDataISO);
                if (satISO !== todayDataISO) {
                    this.nextSaturdayData = await window.db.getTodaySchedule(satISO);
                } else {
                    this.nextSaturdayData = null;
                }

                // Calendar — same hydrate path as doctor/admin.
                const { rangeStart, rangeEnd } = this._computeHydrateRange();
                const entries = await window.db.getScheduleRange(rangeStart, rangeEnd);
                this.scheduleData = {};
                for (const entry of entries) {
                    this.scheduleData[entry.date] = entry;
                }
                this.buildCellHtmlCache();
                await this.initCalendar();
                this._attachMetaListener();
            } catch (e) {
                console.error('[Staff] loadStaffView failed:', e);
            }
        },

        // --- Calendar (Admin View) ---
        async loadAdminView() {
            if (!window.db) await window._dbReady;
            try {
                this.scheduleMeta = await window.db.getScheduleMeta();
                const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();

                // No schedule, or the published schedule is entirely in the
                // past — render the appropriate empty/expired state instead
                // of a calendar (otherwise _computeHydrateRange would produce
                // an inverted range and we'd mount a blank calendar). The
                // listener stays attached so a fresh publish wakes the tab.
                if (!this.scheduleMeta || this.scheduleMeta.endDate < todayISO) {
                    this._attachMetaListener();
                    return;
                }

                const { rangeStart, rangeEnd } = this._computeHydrateRange();
                const entries = await window.db.getScheduleRange(rangeStart, rangeEnd);
                this.scheduleData = {};
                for (const entry of entries) {
                    this.scheduleData[entry.date] = entry;
                }
                this.buildCellHtmlCache();
                await this.initCalendar();
                this._attachMetaListener();
            } catch (e) {
                console.error('[Admin] loadAdminView failed:', e);
            }
        },

        // --- Refresh (re-hydrate + rebuild, called by meta listener) ---
        async refreshSchedule() {
            if (!this.authenticated) return;
            try {
                this.scheduleMeta = await window.db.getScheduleMeta();
                if (!this.scheduleMeta) return;

                const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();

                // If the schedule is now entirely in the past — e.g. an admin
                // tab sat past endDate, or a republish narrowed the range —
                // tear down any stale calendar and clear the cell cache. The
                // x-show'd expired-state messaging will surface via Alpine
                // binding on `scheduleExpired`.
                if (this.scheduleMeta.endDate < todayISO) {
                    if (this.calendar) {
                        this.calendar.destroy();
                        this.calendar = null;
                    }
                    this.scheduleData = {};
                    this.cellHtmlCache = {};
                    return;
                }

                const { rangeStart, rangeEnd } = this._computeHydrateRange();
                const entries = await window.db.getScheduleRange(rangeStart, rangeEnd);
                this.scheduleData = {};
                for (const entry of entries) {
                    this.scheduleData[entry.date] = entry;
                }
                this.buildCellHtmlCache();

                if (this.calendar) {
                    this.calendar.destroy();
                    this.calendar = null;
                }
                await this.initCalendar();

                // Today card visible in both doctor and staff modes.
                // loadTodayData() doesn't reference doctorName — safe to call
                // from either mode after a swap bumps publishedAt.
                if (!this.adminMode) {
                    await this.loadTodayData();
                }
            } catch (e) {
                console.error('[Schedule] refreshSchedule failed:', e);
            }
        },

        // --- Live Listener ---
        /**
         * Attach a Firestore onSnapshot listener on scheduleMeta/current.
         * Calls refreshSchedule() when publishedAt advances.
         * Guards against stale selections: clears swapSelection if edit mode
         * is active when an external update arrives.
         */
        _attachMetaListener() {
            if (this._metaUnsub) this._metaUnsub();
            if (this._backupUnsub) this._backupUnsub();
            this._backupUnsub = window.db.onBackupMetaChange?.(() => this.refreshSchedule());
            const alpine = this;

            this._metaUnsub = window.db.onScheduleMetaChange((meta) => {
                if (!meta.publishedAt) return;

                // Case 1: admin on empty-state tab, schedule just published
                if (!alpine.scheduleMeta) {
                    alpine.refreshSchedule();
                    return;
                }

                // Case 2: normal update — only act when incoming is newer
                const current  = alpine.scheduleMeta.publishedAt?.getTime?.() ?? 0;
                const incoming = meta.publishedAt instanceof Date
                    ? meta.publishedAt.getTime()
                    : new Date(meta.publishedAt).getTime();
                if (incoming <= current) return;

                // Clear any in-progress edit state so the rebuilt calendar
                // doesn't inherit stale references to pre-refresh scheduleData.
                // Three things can be in-flight when an external update lands:
                //   1. An open disambiguation modal whose Promise hasn't resolved
                //      yet — dismissing with null lets the awaiting tap handler
                //      bail cleanly instead of resuming with stale `entry` data
                //      after the rebuild.
                //   2. A `.selected-a` highlight + populated swapSelection.a
                //      whose `.dates`/`.doctor` may no longer match Firestore.
                //   3. Both at once (admin mid-second-tap modal).
                // Toast once if any of these were active.
                if (alpine.editMode) {
                    const hadPendingState = alpine.modalVisible
                        || !!alpine.swapSelection?.a
                        || alpine.reassignModalVisible;
                    if (alpine.modalVisible) {
                        alpine.dismissModal(null);   // resolves pending Promise → handler returns
                    }
                    if (alpine.swapSelection?.a) {
                        alpine.clearSwapSelection();
                    }
                    if (hadPendingState) {
                        alpine.showToast('Schedule updated — selection cleared.');
                    }
                }

                alpine.refreshSchedule();
            });
        },

        buildCellHtmlCache() {
            this.cellHtmlCache = {};
            // Highlight the signed-in doctor's own assignments (doctor view
            // only — admin and office staff see a neutral calendar).
            const me = (!this.adminMode && !this.staffMode) ? this.doctorName : '';
            const mine = (name) => (me && name === me ? ' is-me' : '');
            for (const [dateStr, entry] of Object.entries(this.scheduleData)) {
                let html = '';

                // Holiday pill
                if (entry.holiday) {
                    const shortName = this.holidayShortNames[entry.holiday] || entry.holiday;
                    html += `<div class="holiday-pill">${esc(shortName)}</div>`;
                }

                // Call doctor pill
                if (entry.callDoctor) {
                    const cls = this.getDoctorColorClass(entry.callDoctor);
                    html += `<div class="doctor-name-pill ${cls}${mine(entry.callDoctor)}">${esc(entry.callDoctor)}</div>`;
                }

                // On-call clinic format (2027+): the call doctor also staffs
                // Saturday clinic, so tag their pill instead of repeating the
                // name in a second clinic pill.
                if (isClinicOnCall(entry.clinicDoctor) && entry.callDoctor) {
                    const cls = this.getDoctorColorClass(entry.callDoctor);
                    html += `<div class="clinic-oncall-tag ${cls}">+ Clinic</div>`;
                }

                // Backup line (only when a published backup applies to this
                // day). Plain text, no pill — backup is a rarely used fallback.
                if (entry.backupDoctor) {
                    html += `<div class="backup-line${mine(entry.backupDoctor)}"><span class="backup-mark" aria-hidden="true">&#8627;</span><span class="backup-label">Backup: </span>${esc(entry.backupDoctor)}</div>`;
                }

                // Separate clinic doctor (pre-2027 Saturdays; skip "Closed"
                // and the on-call marker handled above).
                if (entry.clinicDoctor && entry.clinicDoctor !== 'Closed'
                        && !isClinicOnCall(entry.clinicDoctor)) {
                    const cls = this.getDoctorColorClass(entry.clinicDoctor);
                    html += `<div class="clinic-doctor-pill ${cls}${mine(entry.clinicDoctor)}"><span class="clinic-label">Clinic</span>${esc(entry.clinicDoctor)}</div>`;
                }

                this.cellHtmlCache[dateStr] = html;
            }
        },

        holidayShortNames: {
            "Independence Day": "July 4th",
            "Thanksgiving Day": "Thanksgiving",
            "New Year's Day": "New Year's",
            "Christmas Day": "Christmas",
        },

        async initCalendar() {
            if (this.calendar) return;

            // Wait for calendar element to be in DOM
            await new Promise(resolve => {
                const check = () => {
                    const el = document.getElementById('calendar-el');
                    if (el && el.offsetWidth > 0) resolve();
                    else requestAnimationFrame(check);
                };
                check();
            });

            const todayISO = this.mockMode ? "2026-07-01" : getClinicToday();

            const alpine = this;

            // Show every month from the current one through the end of the
            // published schedule. A fixed calendar-year view (multiMonthYear)
            // never drew the next January onward, e.g. Jan-Jun 2027 after a
            // December cross-year publish.
            const spanMonths = calendarSpanMonths(
                todayISO, this.scheduleMeta?.endDate);

            this.calendar = new FullCalendar.Calendar(document.getElementById('calendar-el'), {
                views: {
                    scheduleSpan: {
                        type: 'multiMonth',
                        duration: { months: spanMonths },
                        // Leave the boxes before the 1st and after the last
                        // day blank, as multiMonthYear does; otherwise each
                        // month repeats its neighbours' days and doctors.
                        showNonCurrentDates: false,
                    },
                },
                initialView: 'scheduleSpan',
                initialDate: startOfMonth(todayISO),
                headerToolbar: false,
                // Mock data is pinned to July 2026; align FullCalendar's
                // "today" (ring, past-day fading, month hiding) with it.
                ...(this.mockMode ? { now: '2026-07-08' } : {}),
                height: 'auto',
                multiMonthMaxColumns: 1,
                fixedWeekCount: false,
                // Note: validRange is intentionally omitted — FullCalendar 6.1.15
                // crashes with multiMonth + validRange on sub-year ranges; the
                // view's duration bounds the months instead.
                // Note: dayCellContent hook also crashes with multiMonthYear in 6.1.15.
                // Using dayCellDidMount instead to inject precomputed HTML into cells.

                // Read-only — disable all interaction
                selectable: false,
                editable: false,
                navLinks: false,
                eventStartEditable: false,
                eventDurationEditable: false,

                // Inject precomputed cell HTML after mount
                dayCellDidMount: function(arg) {
                    // Never draw a neighbouring month's day inside a month.
                    if (arg.isOther) return;
                    const d = arg.date;
                    const y = d.getFullYear();
                    const m = String(d.getMonth() + 1).padStart(2, '0');
                    const day = String(d.getDate()).padStart(2, '0');
                    const dateStr = `${y}-${m}-${day}`;

                    const cached = alpine.cellHtmlCache[dateStr];
                    if (cached) {
                        const container = arg.el.querySelector('.fc-daygrid-day-events') ||
                                          arg.el.querySelector('.fc-daygrid-day-frame');
                        if (container) {
                            container.insertAdjacentHTML('beforeend', cached);
                        }
                    }

                    // Apply My Calls filter state to newly mounted cells
                    if (alpine.myCallsFilter) {
                        const entry = alpine.scheduleData[dateStr];
                        const isMyDay = entry && (
                            entry.callDoctor === alpine.doctorName ||
                            entry.backupDoctor === alpine.doctorName ||
                            entry.clinicDoctor === alpine.doctorName
                        );
                        if (!isMyDay) {
                            arg.el.classList.add('fc-day-filtered');
                        }
                    }
                },

                events: [],
            });

            this.calendar.render();

            // Hide month blocks before the current month so the calendar
            // starts at the relevant month without scrolling past the cards.
            setTimeout(() => {
                const todayCell = document.querySelector('.fc-day-today');
                if (!todayCell) return;
                const currentMonth = todayCell.closest('.fc-multimonth-month');
                if (!currentMonth) return;
                let el = currentMonth.previousElementSibling;
                while (el) {
                    if (el.classList.contains('fc-multimonth-month')) {
                        el.style.display = 'none';
                    }
                    el = el.previousElementSibling;
                }
            }, 50);

            // Bind edit-mode click handler using event delegation on the
            // calendar container. Bound once; persists across calendar rebuilds
            // because #calendar-el stays in the DOM when FullCalendar is
            // destroyed and re-created.
            const calEl = document.getElementById('calendar-el');
            if (!calEl._editListenerBound) {
                calEl._editListenerBound = true;
                calEl.addEventListener('click', (e) => {
                    if (!alpine.editMode) return;
                    // Only act on clicks that land on a day cell
                    const cell = e.target.closest('.fc-daygrid-day');
                    if (!cell) return;
                    const dateStr = cell.dataset.date;
                    if (!dateStr) return;

                    if (!alpine.swapSelection.a) {
                        alpine.handleFirstTap(dateStr);
                    } else if (!alpine.swapSelection.b) {
                        alpine.handleSecondTap(dateStr);
                    }
                    // Both slots filled → wait for Apply or Cancel
                });
            }
        },

        // ================================================================
        // ADMIN: EDIT MODE
        // ================================================================

        toggleEditMode() {
            this.editMode = !this.editMode;
            document.body.classList.toggle('edit-mode', this.editMode);
            if (!this.editMode) {
                this.clearSwapSelection();
            }
        },

        clearSwapSelection() {
            document.querySelectorAll('.fc-day-selected-a, .fc-day-selected-b')
                .forEach(el => {
                    el.classList.remove('fc-day-selected-a', 'fc-day-selected-b');
                });
            this.swapSelection = { a: null, b: null };
            this.reassignModalVisible = false;
            this.reassignTargetDoctor = '';
            this.reassignApplying = false;
        },

        /** Open the reassign doctor picker for the currently selected shift. */
        openReassignModal() {
            if (!this.swapSelection.a || this.swapSelection.b) return;
            this.reassignTargetDoctor = '';
            this.reassignModalVisible = true;
        },

        /** Close the reassign modal without applying anything. */
        closeReassignModal() {
            this.reassignModalVisible = false;
            this.reassignTargetDoctor = '';
        },


        _highlightShift(shift, cls) {
            for (const dateStr of shift.dates) {
                const cell = document.querySelector(`.fc-day[data-date="${dateStr}"]`);
                if (cell) cell.classList.add(cls);
            }
        },

        /** Human-readable label for a shift descriptor. */
        _shiftLabel(shift) {
            if (!shift) return '';
            if (shift.dates.length === 1) {
                const d = new Date(shift.dates[0] + 'T12:00:00');
                const dateLabel = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                const typeLabel = shift.shiftType === 'saturday-clinic' ? 'Clinic' : 'Call';
                return `Dr. ${shift.doctor} (${dateLabel} – ${typeLabel})`;
            }
            const start = new Date(shift.dates[0] + 'T12:00:00');
            const end   = new Date(shift.dates[shift.dates.length - 1] + 'T12:00:00');
            const startLabel = start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            const endLabel   = end.toLocaleDateString('en-US',   { month: 'short', day: 'numeric' });
            return `Dr. ${shift.doctor} (${startLabel}–${endLabel} – Weekend)`;
        },

        /** Dynamic text for the swap confirm bar. */
        get swapConfirmText() {
            const { a, b } = this.swapSelection;
            if (!a) return '';
            if (!b) return `Selected: ${this._shiftLabel(a)}. Tap another date to swap, or reassign this shift.`;
            if (a.shiftType !== b.shiftType) {
                const aT = a.shiftType === 'saturday-clinic' ? 'clinic' : 'call';
                const bT = b.shiftType === 'saturday-clinic' ? 'clinic' : 'call';
                return `Type mismatch: first is a ${aT} shift, second is a ${bT} shift. Cancel and try again.`;
            }
            return `Swap ${this._shiftLabel(a)} ↔ ${this._shiftLabel(b)}?`;
        },

        /** True when both shifts are selected but their types don't match. */
        get swapTypeError() {
            const { a, b } = this.swapSelection;
            if (!a || !b) return false;
            return a.shiftType !== b.shiftType;
        },

        /** Human-readable label for the shift being reassigned. */
        get reassignShiftLabel() {
            return this._shiftLabel(this.swapSelection.a);
        },

        /**
         * Doctors available as reassignment targets.
         * Excludes the doctor currently assigned to the selected shift.
         */
        get reassignableDoctors() {
            const current = this.swapSelection.a?.doctor;
            return this.doctors.filter(d => d.name !== current);
        },

        /** Label for the weekend block in the disambiguation modal. */
        get modalBlockLabel() {
            if (!this.modalBlockInfo) return '';
            const dates = this.modalBlockInfo.dates;
            if (!dates || dates.length < 3) return '';
            const fmt = d => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            return `${fmt(dates[0])} – ${fmt(dates[2])}`;
        },

        // ================================================================
        // DISAMBIGUATION MODALS
        // ================================================================

        /** Shows the clinic-vs-call picker. Returns 'clinic'|'call'|null. */
        askClinicOrCall() {
            return new Promise(resolve => {
                this.modalType = 'clinic-or-call';
                this.modalBlockInfo = null;
                this.modalConflicts = [];
                this.modalVisible = true;
                this._modalResolve = resolve;
            });
        },

        /** Shows the block-vs-single picker. Returns 'block'|'single'|null. */
        askBlockOrSingle(block) {
            return new Promise(resolve => {
                this.modalType = 'block-or-single';
                this.modalBlockInfo = block;
                this.modalConflicts = [];
                this.modalVisible = true;
                this._modalResolve = resolve;
            });
        },

        /**
         * Warn that the proposed edit gives a doctor call and clinic duty on
         * the same date. Returns true to retry with the explicit override,
         * otherwise false. The original selection remains untouched.
         */
        askSameDayConflict(conflicts) {
            return new Promise(resolve => {
                this.modalType = 'same-day-conflict';
                this.modalBlockInfo = null;
                this.modalConflicts = Array.isArray(conflicts)
                    ? conflicts.map(conflict => ({ ...conflict }))
                    : [];
                this.modalVisible = true;
                this._modalResolve = resolve;
            });
        },

        /** Human-readable rows for the same-day conflict warning. */

        /** Warn before deliberately selecting a shift entirely in the past. */
        askPastDate(shift) {
            return new Promise(resolve => {
                this.modalType = 'past-date-warning';
                this.modalBlockInfo = {
                    ...shift,
                    dates: Array.isArray(shift?.dates) ? [...shift.dates] : [],
                };
                this.modalConflicts = [];
                this.modalVisible = true;
                this._modalResolve = resolve;
            });
        },

        get pastDateWarningLabel() {
            return this.modalBlockInfo
                ? this._shiftLabel(this.modalBlockInfo)
                : 'This shift';
        },

        async _confirmPastShiftSelection(shift) {
            const { isFullyPastShift } = await import(
                './history-helpers.mjs?v=14'
            );
            if (!isFullyPastShift(shift, this.todayISO)) {
                return true;
            }
            return !!(await this.askPastDate(shift));
        },
        get sameDayConflictRows() {
            const roleLabel = role => role === 'call' || role === 'callDoctor'
                ? 'on-call'
                : role === 'clinic' || role === 'clinicDoctor'
                    ? 'clinic'
                    : String(role || 'another');
            const dateLabel = date => {
                const parsed = new Date(String(date) + 'T12:00:00');
                return Number.isNaN(parsed.getTime())
                    ? String(date || 'Unknown date')
                    : parsed.toLocaleDateString('en-US', {
                        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
                    });
            };

            return this.modalConflicts.map((conflict, index) => ({
                key: [conflict.date || 'date', conflict.doctor || 'doctor', index].join('|'),
                text: 'Dr. ' + (conflict.doctor || 'Unknown') + ' on ' + dateLabel(conflict.date) + ': '
                    + roleLabel(conflict.incomingRole) + ' and '
                    + roleLabel(conflict.existingRole) + ' duties.',
            }));
        },

        /** Called by modal buttons. `choice` is the answer or null (cancel). */
        dismissModal(choice) {
            this.modalVisible = false;
            const resolve = this._modalResolve;
            this._modalResolve = null;
            this.modalType = null;
            this.modalBlockInfo = null;
            this.modalConflicts = [];
            if (resolve) resolve(choice);
        },

        /**
         * Make the required first attempt without a same-day override. Only
         * the typed conflict error opens the warning; all other failures pass
         * through to the existing generic failure/resync path.
         */
        async _applyWithSameDayConfirmation(applyChange, capturedPayload) {
            try {
                await applyChange({ ...capturedPayload, allowSameDayConflict: false });
                return true;
            } catch (error) {
                if (error?.code !== 'same-day-conflict') throw error;

                const confirmed = await this.askSameDayConflict(error.conflicts);
                if (!confirmed) return false;

                await applyChange({ ...capturedPayload, allowSameDayConflict: true });
                return true;
            }
        },

        // ================================================================
        // SHIFT RESOLUTION
        // ================================================================

        /**
         * Resolve a tapped date to a shift descriptor.
         * Sequential logic per plan:
         *   1. Saturday with both call+clinic → ask clinic vs call
         *   2. Fri/Sat/Sun in a same-doctor block → ask block vs single
         *   3. Auto-resolve remaining cases
         *
         * Returns { shiftType, dates, doctor } or null (user cancelled modal).
         * Throws UnswappableTap for unswappable cells (caller shows toast).
         */
        async resolveTappedShift(dateStr) {
            const entry = this.scheduleData[dateStr];
            if (!entry) {
                throw new UnswappableTap(
                    `No published schedule entry for ${dateStr} — nothing to swap.`
                );
            }

            const d = new Date(dateStr + 'T12:00:00');
            const isSat = d.getDay() === 6;
            // The on-call clinic marker is not a separate clinic slot: clinic
            // follows the call doctor, so treat it like a closed clinic here.
            const CLOSED = ['', 'Closed'];
            const isClosed = v => !v || CLOSED.includes(v) || isClinicOnCall(v);

            // Step 1: Saturday with BOTH call + clinic → ask clinic-vs-call first.
            // Clinic pick short-circuits (never a weekend-block swap).
            if (isSat && !isClosed(entry.clinicDoctor) && !isClosed(entry.callDoctor)) {
                const pick = await this.askClinicOrCall();
                if (pick === null) return null;
                if (pick === 'clinic') {
                    return { shiftType: 'saturday-clinic', dates: [dateStr], doctor: entry.clinicDoctor };
                }
                // pick === 'call' → fall through to weekend-block check
            }

            // Step 2: Fri/Sat/Sun inside a same-doctor block → ask block vs single.
            const block = detectWeekendBlock(dateStr, this.scheduleData);
            if (block) {
                const pick = await this.askBlockOrSingle(block);
                if (pick === null) return null;
                if (pick === 'block') {
                    return { shiftType: 'weekend-block', dates: block.dates, doctor: block.doctor };
                }
                // pick === 'single' → fall through to single-day resolution
            }

            // Step 3: Auto-resolve single-day shift.
            if (isSat && isClosed(entry.callDoctor) && !isClosed(entry.clinicDoctor)) {
                return { shiftType: 'saturday-clinic', dates: [dateStr], doctor: entry.clinicDoctor };
            }

            // Final guard: reject closed / unassigned call slots immediately
            // so the admin never reaches Apply with a bad selection.
            if (isClosed(entry.callDoctor)) {
                const bothEmpty = isClosed(entry.clinicDoctor);
                throw new UnswappableTap(
                    bothEmpty
                        ? `${dateStr} has no on-call or clinic assignment — nothing to swap.`
                        : `${dateStr} has no on-call assignment (marked "${entry.callDoctor || 'empty'}"). Nothing to swap.`
                );
            }

            return { shiftType: 'single-call', dates: [dateStr], doctor: entry.callDoctor };
        },

        // ================================================================
        // TAP HANDLERS
        // ================================================================

        async handleFirstTap(dateStr) {
            let shift;
            try {
                shift = await this.resolveTappedShift(dateStr);
            } catch (e) {
                if (e instanceof UnswappableTap) { this.showToast(e.message); return; }
                throw e;
            }
            if (!shift) return; // user cancelled modal — do nothing
            if (!(await this._confirmPastShiftSelection(shift))) return;

            this.clearSwapSelection();
            this.swapSelection = { a: shift, b: null };
            this._highlightShift(shift, 'fc-day-selected-a');
        },

        async handleSecondTap(dateStr) {
            // Reject re-tapping a date already in selection A
            if (this.swapSelection.a && this.swapSelection.a.dates.includes(dateStr)) {
                this.showToast('That date is already selected — tap a different date.');
                return;
            }

            let shift;
            try {
                shift = await this.resolveTappedShift(dateStr);
            } catch (e) {
                if (e instanceof UnswappableTap) { this.showToast(e.message); return; }
                throw e;
            }
            if (!shift) return;
            if (!(await this._confirmPastShiftSelection(shift))) return;

            // Reject shift-type mismatch immediately (show inline via swapConfirmText too)
            if (shift.shiftType !== this.swapSelection.a.shiftType) {
                const aT = this.swapSelection.a.shiftType === 'saturday-clinic' ? 'clinic' : 'call';
                const bT = shift.shiftType === 'saturday-clinic' ? 'clinic' : 'call';
                this.showToast(`Type mismatch: first is a ${aT} shift, this is a ${bT} shift.`);
                return;
            }

            this.swapSelection = { a: this.swapSelection.a, b: shift };
            this._highlightShift(shift, 'fc-day-selected-b');
        },

        // ================================================================
        // APPLY SWAP
        // ================================================================

        buildSwapPayload() {
            const { a, b } = this.swapSelection;
            if (!a || !b) return null;
            return {
                shiftType: a.shiftType,
                datesA: [...a.dates],
                doctorA: a.doctor,
                datesB: [...b.dates],
                doctorB: b.doctor,
                editBy: this.signedInEmail,
            };
        },

        async applySelectedSwap() {
            const swap = this.buildSwapPayload();
            if (!swap) return;
            this.swapApplying = true;
            try {
                const applied = await this._applyWithSameDayConfirmation(
                    payload => window.db.applyCallSwap(payload),
                    swap,
                );
                if (!applied) return;

                this.showToast('Swap applied');
                this.clearSwapSelection();
                // Do NOT call refreshSchedule() here — the transaction bumped
                // scheduleMeta.publishedAt so the onScheduleMetaChange listener
                // will fire and rebuild the calendar exactly once.
            } catch (e) {
                this.showToast(e.message || 'Swap failed. Please try again.');
                this.clearSwapSelection();
                // On failure no publishedAt bump happened, so the listener won't
                // fire. Explicitly resync to authoritative Firestore state.
                await this.refreshSchedule();
            } finally {
                this.swapApplying = false;
            }
        },

        /**
         * Apply a one-way reassignment of the selected shift to reassignTargetDoctor.
         * On success: toast + clear selection (publishedAt bump triggers auto-refresh).
         * On failure: toast + explicit resync (no publishedAt bump occurred).
         */
        async applyReassignment() {
            const shift = this.swapSelection.a;
            if (!shift || !this.reassignTargetDoctor) return;

            const toDoctor = this.reassignTargetDoctor;   // capture before clearSwapSelection nulls state
            const reassign = {
                shiftType: shift.shiftType,
                dates: [...shift.dates],
                fromDoctor: shift.doctor,
                toDoctor,
                editBy: this.signedInEmail,
            };
            this.reassignApplying = true;
            try {
                const applied = await this._applyWithSameDayConfirmation(
                    payload => window.db.applyCallReassign(payload),
                    reassign,
                );
                if (!applied) return;

                this.showToast(`Reassigned to Dr. ${toDoctor}`);
                this.reassignModalVisible = false;
                this.reassignTargetDoctor = '';
                this.clearSwapSelection();
                // publishedAt bump triggers live listener; no manual refresh needed
            } catch (e) {
                this.showToast(e.message || 'Reassignment failed. Please try again.');
                this.reassignModalVisible = false;
                this.reassignTargetDoctor = '';
                this.clearSwapSelection();
                // No metadata bump occurred on failure, so resync explicitly.
                await this.refreshSchedule();
            } finally {
                this.reassignApplying = false;
            }
        },

        // ================================================================
        // PERMANENT SCHEDULE HISTORY (admin)
        // ================================================================

        get selectedHistoryArchive() {
            return this.historyArchives.find(
                archive => archive.id === this.selectedHistoryArchiveId
            ) || null;
        },

        formatArchiveDateRange(archive) {
            if (!archive?.startDate || !archive?.endDate) return '';
            return this.formatDate(archive.startDate) + ' - '
                + this.formatDate(archive.endDate);
        },

        async openHistoryModal() {
            if (!this.adminMode) return;
            this.historyModalVisible = true;
            this.historyLoading = true;
            this.historyError = '';
            try {
                this.historyArchives = await window.db.getScheduleArchives();
                if (!this.historyArchives.length) {
                    this.selectedHistoryArchiveId = '';
                    this.selectedHistoryChanges = [];
                    this.historyError = 'No schedule history is available.';
                    return;
                }
                const activeId = this.scheduleMeta?.activeArchiveId;
                const selectedStillExists = this.historyArchives.some(
                    archive => archive.id === this.selectedHistoryArchiveId
                );
                if (!selectedStillExists) {
                    const active = this.historyArchives.find(
                        archive => archive.id === activeId
                    );
                    this.selectedHistoryArchiveId =
                        (active || this.historyArchives[0]).id;
                }
                await this.loadSelectedHistoryArchive();
            } catch (error) {
                console.error('[History] Failed to load archives:', error);
                this.historyError = 'Schedule history could not be loaded. Try again.';
            } finally {
                this.historyLoading = false;
            }
        },

        closeHistoryModal() {
            this.historyModalVisible = false;
            this.historyError = '';
        },

        async loadSelectedHistoryArchive() {
            const archiveId = this.selectedHistoryArchiveId;
            if (!archiveId) {
                this.selectedHistoryChanges = [];
                return;
            }
            this.historyLoading = true;
            this.historyError = '';
            try {
                const changes = await window.db.getArchiveChanges(archiveId);
                if (this.selectedHistoryArchiveId !== archiveId) return;
                const { formatTimelineItems } = await import(
                    './history-helpers.mjs?v=14'
                );
                const items = formatTimelineItems(changes, CLINIC_TIMEZONE);
                this.selectedHistoryChanges = items.map(item => ({
                    ...item.change,
                    _timelineTitle: item.title,
                    _timelineTransitions: item.transitions,
                }));
            } catch (error) {
                console.error('[History] Failed to load archive changes:', error);
                if (this.selectedHistoryArchiveId === archiveId) {
                    this.selectedHistoryChanges = [];
                    this.historyError =
                        'Changes for this schedule could not be loaded. Try again.';
                }
            } finally {
                if (this.selectedHistoryArchiveId === archiveId) {
                    this.historyLoading = false;
                }
            }
        },

        formatHistoryChangeHeading(change) {
            return change?._timelineTitle || '';
        },

        formatHistoryTransitions(change) {
            return (change?._timelineTransitions || []).map(
                (transition, index) => ({
                    key: (change?.id || 'change') + '|' + index + '|'
                        + transition.before + '|' + transition.after,
                    text: transition.text,
                })
            );
        },

        _scheduleRows(entries) {
            return entries.map(entry => ({
                Date: entry.date,
                Day: entry.day || this._dayNameFromISO(entry.date),
                Holiday: entry.holiday || '',
                Call_Doctor: entry.callDoctor || '',
                Clinic_Doctor: entry.clinicDoctor || '',
                Backup_Doctor: entry.backupDoctor || '',
            }));
        },

        async _downloadHistoryTarget(target) {
            const archive = this.selectedHistoryArchive;
            if (!archive) {
                this.showToast('Select a schedule first.');
                return;
            }
            try {
                const {
                    snapshotDownloadInfo,
                    validateCompleteSchedule,
                } = await import('./history-helpers.mjs?v=14');
                const info = snapshotDownloadInfo(
                    archive,
                    this.scheduleMeta?.activeArchiveId,
                    target,
                );
                if (!info.ok) {
                    this.showToast(info.message);
                    return;
                }
                const entries = info.dataSource === 'live'
                    ? await window.db.getScheduleRangeFromServer(
                        archive.startDate,
                        archive.endDate,
                    )
                    : await window.db.getArchiveSchedule(
                        archive.id,
                        info.dataSource,
                    );
                const checked = validateCompleteSchedule(
                    entries,
                    archive,
                    info.dataSource === 'final' ? 'final' : info.dataSource,
                );
                if (!checked.ok) {
                    this.showToast(checked.message, { duration: 8000 });
                    return;
                }
                this._downloadCsv(
                    info.filename,
                    this._rowsToCsv(this._scheduleRows(checked.entries)),
                );
                this.showToast(info.label + ' downloaded.');
            } catch (error) {
                console.error('[History] Snapshot download failed:', error);
                this.showToast('Download failed. Try again.');
            }
        },

        downloadHistoryBaseline() {
            return this._downloadHistoryTarget('original');
        },

        downloadHistoryCurrentOrFinal() {
            const archive = this.selectedHistoryArchive;
            const target = archive?.id === this.scheduleMeta?.activeArchiveId
                ? 'current'
                : 'final';
            return this._downloadHistoryTarget(target);
        },

        // ================================================================
        // CSV EXPORT (admin)
        // ================================================================

        /** Quote a CSV field if it contains comma, quote, or newline. */
        _csvCell(v) {
            const s = (v ?? '').toString();
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        },

        /** Build a CSV string from rows of {Date, Day, Holiday, Call_Doctor, Clinic_Doctor}.
         *  Backup_Doctor is opt-in: only the live full-schedule export carries it.
         *  Archive snapshots and change exports predate backups and stay 5-column,
         *  which is also the shape the scheduler's backfill tool reads. */
        _rowsToCsv(rows, includeBackup = false) {
            const headers = ['Date', 'Day', 'Holiday', 'Call_Doctor', 'Clinic_Doctor'];
            if (includeBackup) headers.push('Backup_Doctor');
            const lines = [headers.join(',')];
            for (const r of rows) {
                lines.push(headers.map(h => this._csvCell(r[h])).join(','));
            }
            return lines.join('\r\n') + '\r\n';
        },

        /** Derive the weekday name from an ISO date, used only as a defensive export fallback. */
        _dayNameFromISO(iso) {
            return new Date(iso + 'T12:00:00')
                .toLocaleDateString('en-US', { weekday: 'long' });
        },

        /** Trigger a client-side CSV download (same Blob/anchor pattern as the ICS button). */
        _downloadCsv(filename, csv) {
            this._downloadBlob(
                filename, new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        },

        /** Trigger a client-side download of any Blob. */
        _downloadBlob(filename, blob) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            // Defer revoke: revoking in the same tick as click() can break the
            // download on some Safari/iOS flows that read the Blob asynchronously.
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        },

        /** Export the FULL published schedule, adding the backup doctor column.
         *  Fetches the entire scheduleMeta range from the server — does NOT use
         *  the in-memory scheduleData, which only holds current-month-forward. */
        async exportFullScheduleCsv() {
            if (!this.scheduleMeta?.startDate || !this.scheduleMeta?.endDate) {
                this.showToast('No published schedule to export.');
                return;
            }
            const { startDate, endDate } = this.scheduleMeta;
            try {
                const entries = await window.db.getScheduleRangeFromServer(startDate, endDate);
                const { validateCompleteSchedule } = await import(
                    './history-helpers.mjs?v=14'
                );
                const checked = validateCompleteSchedule(
                    entries,
                    this.scheduleMeta,
                    'current',
                );
                if (!checked.ok) {
                    this.showToast(checked.message, { duration: 8000 });
                    return;
                }
                const rows = this._scheduleRows(checked.entries);
                this._downloadCsv(
                    'Schedule_' + startDate + '_' + endDate + '_CURRENT.csv',
                    this._rowsToCsv(rows, true),
                );
                this.showToast(
                    'Exported current schedule: ' + rows.length + ' days '
                    + '(' + startDate + '…' + endDate + ').'
                );
            } catch (e) {
                console.error('[Export] Full schedule export failed:', e);
                this.showToast('Export failed — could not read the full schedule. Try again.');
            }
        },

        /**
         * Export every permanently changed date for the selected archive,
         * collapsed to one current/final row per affected date.
         */
        async exportChangesCsv() {
            if (this.changesExporting) return;
            this.changesExporting = true;
            try {
                if (!this.historyArchives.length) {
                    this.historyArchives = await window.db.getScheduleArchives();
                }
                if (!this.historyArchives.length) {
                    this.showToast('No published schedule history is available.');
                    return;
                }

                let archive = this.selectedHistoryArchive;
                if (!archive) {
                    const activeId = this.scheduleMeta?.activeArchiveId;
                    archive = this.historyArchives.find(
                        item => item.id === activeId
                    ) || this.historyArchives[0];
                    this.selectedHistoryArchiveId = archive.id;
                }

                const changes = await window.db.getArchiveChanges(archive.id);
                if (!changes.length) {
                    this.showToast('No recorded changes for this schedule.');
                    return;
                }

                const active = archive.id === this.scheduleMeta?.activeArchiveId;
                const entries = active
                    ? await window.db.getScheduleRangeFromServer(
                        archive.startDate,
                        archive.endDate,
                    )
                    : await window.db.getArchiveSchedule(archive.id, 'final');
                const {
                    buildChangedRows,
                    validateCompleteSchedule,
                } = await import('./history-helpers.mjs?v=14');
                const checked = validateCompleteSchedule(
                    entries,
                    archive,
                    active ? 'current' : 'final',
                );
                if (!checked.ok) {
                    this.showToast(checked.message, { duration: 8000 });
                    return;
                }
                const changed = buildChangedRows(changes, checked.entries);
                if (!changed.ok) {
                    this.showToast(changed.message, { duration: 8000 });
                    return;
                }

                this._downloadCsv(
                    'Schedule_' + archive.startDate + '_' + archive.endDate
                        + '_CHANGES.csv',
                    this._rowsToCsv(changed.rows),
                );
                this.showToast(
                    'Exported ' + changed.rows.length
                        + ' permanently changed day(s) to CSV.'
                );
            } catch (error) {
                console.error('[History] Changes export failed:', error);
                this.showToast('Changes export failed. Try again.');
            } finally {
                this.changesExporting = false;
            }
        },
        // ================================================================
        // TOAST
        // ================================================================

        showToast(message, options = {}) {
            this.toastMessage = message;
            this.toastVisible = true;
            if (this._toastTimer) clearTimeout(this._toastTimer);
            const duration = options.duration ?? 4000;
            this._toastTimer = setTimeout(() => { this.toastVisible = false; }, duration);
        },

        // --- Holidays Modal ---
        async openHolidaysModal() {
            this.holidaysModalVisible = true;
            await this.loadHolidayRows();
        },

        closeHolidaysModal() {
            this.holidaysModalVisible = false;
        },

        // This year's and next year's holidays. The calendar only hydrates
        // from the 1st of the current month, so the modal reads the WHOLE
        // live period itself (usually served from the Firestore cache) and
        // expands each labeled holiday date into the days its doctor covers;
        // holidays outside the published schedule come from the holiday
        // history on /holidays, marked Planned when still ahead
        // (js/holiday-helpers.mjs). Display only: nothing here is editable.
        async loadHolidayRows() {
            this.holidaysError = '';
            const meta = this.scheduleMeta;
            const hasLive = !!(meta && meta.startDate && meta.endDate);
            const today = this.mockMode ? '2026-07-01' : getClinicToday();
            this.holidaysLoading = true;
            try {
                const helpers = await import('./holiday-helpers.mjs?v=3');
                // The set in progress, not the calendar year: on Jan 1-3 the
                // New Year's Day block still belongs to last year's set.
                const year = helpers.currentHolidaySetYear(today);
                const years = [year, year + 1];
                const [entries, plan] = await Promise.all([
                    hasLive
                        ? window.db.getScheduleRange(meta.startDate, meta.endDate)
                        : Promise.resolve([]),
                    // The plan is a bonus: without it the published
                    // holidays still show.
                    window.db.getHolidayPlan(years).catch((e) => {
                        console.warn('[Holidays] Holiday plan unavailable:', e);
                        return [];
                    }),
                ]);
                this.holidaySections = helpers.buildYearHolidaySections(entries, plan, {
                    years,
                    liveStart: hasLive ? meta.startDate : '',
                    liveEnd: hasLive ? meta.endDate : '',
                    today,
                    doctorName: this.doctorName,
                });
                this.holidayRows = this.holidaySections.flatMap((s) => s.rows);
            } catch (e) {
                console.error('[Holidays] Failed to load holidays:', e);
                this.holidaysError = 'Could not load holidays. '
                    + 'Check your connection and try again.';
            } finally {
                this.holidaysLoading = false;
            }
        },

        get holidayList() {
            return this.holidayRows;
        },

        // --- Helpers ---
        formatDate(dateStr) {
            const d = new Date(dateStr + 'T12:00:00');
            return d.toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
            });
        },
    };
}
