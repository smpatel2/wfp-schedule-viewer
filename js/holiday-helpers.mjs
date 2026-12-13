/**
 * Holiday call blocks for the Holidays modal (pure module, no DOM/Firebase).
 *
 * Firestore labels only a holiday's own date (/schedule/{date}.holiday), but
 * the doctor assigned to a holiday covers a block of days. The covered-day
 * rules mirror helpers.get_holiday_covered_dates() in the Python scheduler —
 * change both together:
 *   - Memorial Day / Labor Day: Friday through the Monday holiday.
 *   - Thanksgiving A (Thu) / B (Sat): that day and the next.
 *   - New Year's Day / Independence Day / Christmas Day on Fri, Sat or Sun:
 *     the whole Fri-Sun weekend; on a weekday, the day itself.
 *   - Anything else: the day itself.
 */

const FULL_WEEKEND_HOLIDAYS = [
    "New Year's Day", 'Independence Day', 'Christmas Day',
];

function addDaysISO(iso, days) {
    const date = new Date(`${iso}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function weekdayISO(iso) {
    return new Date(`${iso}T12:00:00Z`).getUTCDay();   // 0 = Sun .. 6 = Sat
}

function formatDay(iso, options) {
    return new Date(`${iso}T12:00:00Z`).toLocaleDateString(
        'en-US', { ...options, timeZone: 'UTC' });
}

/** Calendar dates (ISO) covered by the call assignment for one holiday. */
export function holidayCoveredDates(name, dateISO) {
    const label = String(name || '');
    if (label === 'Memorial Day' || label === 'Labor Day') {
        return [-3, -2, -1, 0].map((offset) => addDaysISO(dateISO, offset));
    }
    if (label === 'Thanksgiving A' || label === 'Thanksgiving B') {
        return [dateISO, addDaysISO(dateISO, 1)];
    }
    if (FULL_WEEKEND_HOLIDAYS.some((h) => label.includes(h))) {
        const dow = weekdayISO(dateISO);
        if (dow === 5 || dow === 6 || dow === 0) {
            const friday = addDaysISO(dateISO, dow === 5 ? 0 : dow === 6 ? -1 : -2);
            return [friday, addDaysISO(friday, 1), addDaysISO(friday, 2)];
        }
    }
    return [dateISO];
}

/**
 * "Fri, Dec 25" or "Fri, Dec 25 – Sun, Dec 27"; with `withYear`, the year
 * follows the last day ("Fri, Dec 31 – Sun, Jan 2, 2028").
 */
export function formatHolidayRange(firstISO, lastISO, { withYear = false } = {}) {
    const opts = { weekday: 'short', month: 'short', day: 'numeric' };
    const first = formatDay(firstISO, opts);
    const range = firstISO === lastISO ? first : `${first} – ${formatDay(lastISO, opts)}`;
    return withYear ? `${range}, ${lastISO.slice(0, 4)}` : range;
}

function runDays(run) {
    const opts = { weekday: 'short' };
    const first = formatDay(run.first, opts);
    return run.first === run.last ? first : `${first}–${formatDay(run.last, opts)}`;
}

// Holiday-history row names (the /holidays `assignments` keys) -> the
// published schedule's labels, plus the day offset from the marker date.
// Thanksgiving A and B share the Thanksgiving Day marker; B is Saturday.
const PLAN_ROWS = {
    'Memorial Day': ['Memorial Day', 0],
    'July 4th': ['Independence Day', 0],
    'Labor Day': ['Labor Day', 0],
    'Thanksgiving A': ['Thanksgiving A', 0],
    'Thanksgiving B': ['Thanksgiving B', 2],
    'Christmas': ['Christmas Day', 0],
    "New Year's Day": ["New Year's Day", 0],
};

/**
 * The holiday set in progress on `todayISO`: a year's set ends with the
 * following New Year's Day block (Jan 1, or its Fri-Sun weekend), so on
 * Jan 1-3, 2027 the current set is still 2026.
 */
export function currentHolidaySetYear(todayISO) {
    const year = Number(String(todayISO).slice(0, 4));
    const nyd = holidayCoveredDates("New Year's Day", `${year}-01-01`);
    return todayISO <= nyd[nyd.length - 1] ? year - 1 : year;
}

/** Holiday set (history year) of a holiday dated `dateISO`. */
export function holidaySetYear(name, dateISO) {
    const year = Number(String(dateISO).slice(0, 4));
    return String(name).includes("New Year's Day") ? year - 1 : year;
}

/**
 * Whole-year Holidays list: the published schedule where it covers a
 * holiday (so viewer swaps show), the holiday history everywhere else.
 *
 * @param {Array<object>} entries Schedule docs for the whole live period.
 * @param {Array<object>} planDocs /holidays docs with setYear + assignments
 *     ({name, date, setYear, assignments: {"Christmas": "Mackey", ...}}).
 * @param {{years: number[], liveStart?: string, liveEnd?: string,
 *     today?: string, doctorName?: string}} options
 * @returns {Array<{year: number, rows: Array<object>}>} one section per year
 *     that has any holiday; rows add `isPlanned` (after the published
 *     schedule, from the holiday plan only).
 */
export function buildYearHolidaySections(entries, planDocs, {
    years = [], liveStart = '', liveEnd = '', today = '', doctorName = '',
} = {}) {
    const wanted = new Set(years.map(Number));
    const rows = buildHolidayRows(entries, { today, doctorName })
        .map((row) => ({
            ...row,
            setYear: holidaySetYear(row.name, row.key.slice(0, 10)),
            isPlanned: false,
        }));
    const inLive = (date) => !!liveStart && !!liveEnd
        && date >= liveStart && date <= liveEnd;

    for (const doc of Array.isArray(planDocs) ? planDocs : []) {
        if (!doc || typeof doc.date !== 'string' || !doc.assignments) continue;
        for (const [rowName, rawDoctor] of Object.entries(doc.assignments)) {
            const spec = PLAN_ROWS[rowName];
            const doctor = String(rawDoctor || '').trim();
            if (!spec || !doctor) continue;
            const [name, offset] = spec;
            const anchor = addDaysISO(doc.date, offset);
            const covered = holidayCoveredDates(name, anchor);
            // The published schedule is authoritative wherever it reaches.
            if (covered.some(inLive)) continue;
            const firstDate = covered[0];
            const lastDate = covered[covered.length - 1];
            rows.push({
                key: `${anchor}_${name}`,
                name,
                firstDate,
                lastDate,
                dateLabel: formatHolidayRange(firstDate, lastDate),
                doctors: [doctor],
                doctorLabel: `Dr. ${doctor}`,
                isMine: !!doctorName && doctor === doctorName,
                isPast: !!today && lastDate < today,
                isPlanned: !!liveEnd ? firstDate > liveEnd : !(today && lastDate < today),
                setYear: Number(doc.setYear) || holidaySetYear(name, anchor),
            });
        }
    }

    const sections = new Map();
    for (const row of rows) {
        if (wanted.size && !wanted.has(row.setYear)) continue;
        if (!sections.has(row.setYear)) sections.set(row.setYear, []);
        sections.get(row.setYear).push(row);
    }
    return [...sections.entries()]
        .sort(([a], [b]) => a - b)
        .map(([year, list]) => ({
            year,
            rows: list
                .sort((a, b) => a.firstDate.localeCompare(b.firstDate)
                    || a.name.localeCompare(b.name))
                // New Year's Day sits under the previous year's heading:
                // say which January it is.
                .map((row) => (row.lastDate.slice(0, 4) === String(year) ? row : {
                    ...row,
                    dateLabel: formatHolidayRange(row.firstDate, row.lastDate,
                        { withYear: true }),
                })),
        }));
}

/**
 * One modal row per holiday in the published period.
 *
 * @param {Array<object>} entries Schedule docs for the WHOLE live period
 *     ({date, holiday, callDoctor, ...}). Covered days outside it are
 *     dropped (e.g. a block that straddles the period boundary).
 * @param {{today?: string, doctorName?: string}} options
 * @returns {Array<object>} rows: {key, name, firstDate, lastDate, dateLabel,
 *     doctors, doctorLabel, isMine, isPast}
 */
export function buildHolidayRows(entries, { today = '', doctorName = '' } = {}) {
    const byDate = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry && typeof entry.date === 'string') byDate.set(entry.date, entry);
    }
    const labeled = [...byDate.values()]
        .filter((entry) => entry.holiday)
        .sort((a, b) => a.date.localeCompare(b.date));

    // Group consecutive days carrying the same label. Current schedules label
    // only the holiday itself (one-day groups); older ones may label every
    // covered day. Use the day whose rule-based block contains the whole
    // group as the holiday date, falling back to the group itself.
    const groups = [];
    for (const entry of labeled) {
        const name = String(entry.holiday).trim();
        const last = groups[groups.length - 1];
        if (last && last.name === name
                && addDaysISO(last.dates[last.dates.length - 1], 1) === entry.date) {
            last.dates.push(entry.date);
        } else {
            groups.push({ name, dates: [entry.date] });
        }
    }

    const rows = [];
    for (const group of groups) {
        const { name } = group;
        const anchorDate = group.dates.find((date) => {
            const block = holidayCoveredDates(name, date);
            return group.dates.every((day) => block.includes(day));
        });
        const covered = anchorDate
            ? holidayCoveredDates(name, anchorDate)
            : group.dates;
        const dates = [...new Set([...covered, ...group.dates])]
            .filter((date) => byDate.has(date))
            .sort();
        const anchor = { date: anchorDate || group.dates[0] };

        // Consecutive days by the same call doctor form one run, so a block
        // split by a viewer swap lists each doctor with their days.
        const runs = [];
        for (const date of dates) {
            const doctor = byDate.get(date).callDoctor || '';
            const last = runs[runs.length - 1];
            if (last && last.doctor === doctor && addDaysISO(last.last, 1) === date) {
                last.last = date;
            } else {
                runs.push({ doctor, first: date, last: date });
            }
        }
        const doctors = [...new Set(runs.map((run) => run.doctor).filter(Boolean))];
        const doctorLabel = runs.length === 1
            ? (runs[0].doctor ? `Dr. ${runs[0].doctor}` : 'Unassigned')
            : runs.map((run) => `${run.doctor ? `Dr. ${run.doctor}` : 'Unassigned'}`
                + ` (${runDays(run)})`).join(' · ');

        const firstDate = dates[0];
        const lastDate = dates[dates.length - 1];
        rows.push({
            key: `${anchor.date}_${name}`,
            name,
            firstDate,
            lastDate,
            dateLabel: formatHolidayRange(firstDate, lastDate),
            doctors,
            doctorLabel,
            isMine: !!doctorName && doctors.includes(doctorName),
            isPast: !!today && lastDate < today,
        });
    }
    return rows;
}
