"use strict";

/* =========================================================
   APLUS TUTORS - ADMIN RESULTS
   CBT and quiz attempts, per-subject CBT scores,
   delete / clear CBT attempts, PDF download.

   Needs from appwrite.js: DATABASE_ID, tablesDB, Query,
   USERS_TABLE_ID, CBT_ATTEMPTS_TABLE_ID, CBT_ANSWERS_TABLE_ID,
   QUIZ_ATTEMPTS_TABLE_ID, SUBJECTS_TABLE_ID, TOPICS_TABLE_ID
========================================================= */

const RESULTS_PAGE_SIZE = 25;
const RESULTS_PASS_MARK = 50;
const RESULTS_SETTINGS_TABLE_ID = "cbt_settings";

let resultsInitialized = false;
let resultsLoading = false;
let resultsBusy = false;           // deleting or building a PDF
let resultsAuthUser = null;
let resultsAdminProfile = null;
let resultsAll = [];               // CBT + quiz attempts, newest first
let resultsFiltered = [];
let resultsCurrentPage = 1;
let resultsType = "all";           // all | cbt | quiz
let resultsSubjectNames = new Map();
let resultsBreakdowns = new Map(); // attemptId -> [{name, correct, total, unanswered}]
let resultsPending = new Map();    // attemptId -> Promise
let resultsFailed = new Set();
let resultsOpenKey = null;

const resultsEl = id => document.getElementById(id);


/* ---------- startup ---------- */

document.addEventListener("aplusAuthReady", async event => {
    if (resultsInitialized) return;
    resultsInitialized = true;

    resultsAuthUser = event.detail.authUser;
    resultsAdminProfile = event.detail.user;

    bindResultsEvents();
    await loadAdminResults();
});


function bindResultsEvents() {
    const on = (id, type, handler) => resultsEl(id)?.addEventListener(type, handler);
    const refilter = () => { resultsCurrentPage = 1; applyResultsFilters(); };

    on("refreshResultsBtn", "click", () => { if (!resultsBusy) loadAdminResults(); });
    on("resultsSearch", "input", refilter);
    on("departmentFilter", "change", refilter);
    on("statusFilter", "change", refilter);
    on("resultsDateFilter", "change", refilter);

    on("previousResultsPage", "click", () => {
        if (resultsCurrentPage > 1) { resultsCurrentPage--; renderResultsTable(); }
    });
    on("nextResultsPage", "click", () => {
        if (resultsCurrentPage < resultsTotalPages()) { resultsCurrentPage++; renderResultsTable(); }
    });

    document.querySelectorAll("[data-results-type]").forEach(tab => {
        tab.addEventListener("click", () => {
            resultsType = tab.dataset.resultsType;
            document.querySelectorAll("[data-results-type]").forEach(other => {
                other.classList.toggle("is-active", other === tab);
                other.setAttribute("aria-pressed", String(other === tab));
            });
            updateResultsStatistics();
            refilter();
        });
    });

    on("resultsTableBody", "click", event => {
        const button = event.target.closest("button[data-action]");
        if (!button) return;
        const attempt = resultsAll.find(item => item.key === button.dataset.key);
        if (!attempt) return;
        if (button.dataset.action === "view") openResultsDetail(attempt);
        if (button.dataset.action === "delete") deleteOneCbtAttempt(attempt);
    });

    on("downloadResultsPdfBtn", "click", downloadResultsPdf);
    on("clearCbtAttemptsBtn", "click", clearAllCbtAttempts);

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") closeResultsDetail();
    });
}


/* ---------- loading ---------- */

async function loadAdminResults() {
    if (resultsLoading) return;
    resultsLoading = true;
    setResultsLoading(true);
    showResultsMessage("Loading examination records...", "loading");

    try {
        if (!resultsAuthUser?.$id) {
            throw new Error("Administrator authentication is not ready.");
        }
        if (String(resultsAdminProfile?.role || "").toLowerCase() !== "admin") {
            throw new Error("Administrator access could not be verified.");
        }

        const warnings = [];
        const optional = async (label, getTableId) => {
            try {
                return await fetchAllResultsRows(getTableId());
            } catch (error) {
                console.warn(`Unable to load ${label}:`, error);
                warnings.push(label);
                return [];
            }
        };

        const [cbt, users, quiz, settings, subjects, topics] = await Promise.all([
            fetchAllResultsRows(CBT_ATTEMPTS_TABLE_ID),
            fetchAllResultsRows(USERS_TABLE_ID),
            optional("quiz attempts", () => QUIZ_ATTEMPTS_TABLE_ID),
            optional("exam names", () => RESULTS_SETTINGS_TABLE_ID),
            optional("subject names", () => SUBJECTS_TABLE_ID),
            optional("topic names", () => TOPICS_TABLE_ID)
        ]);

        const students = new Map();
        users.filter(user => String(user.role || "").toLowerCase() === "student")
            .forEach(user => {
                students.set(user.$id, user);
                if (user.userId) students.set(user.userId, user);
            });

        const nameOf = row => [row.examName, row.examTypeName, row.examType,
            row.subjectName, row.topicName, row.name, row.title]
            .find(value => typeof value === "string" && value.trim())?.trim();

        const examNames = new Map();
        settings.forEach(row => {
            [row.$id, row.examTypeId, row.examId].filter(Boolean)
                .forEach(id => examNames.set(String(id), nameOf(row)));
        });
        resultsSubjectNames = new Map(subjects.map(row =>
            [row.$id, row.subjectName || row.name || row.title || row.$id]));
        const topicNames = new Map(topics.map(row =>
            [row.$id, row.topicName || row.name || row.title || row.$id]));

        const enrich = (row, type) => {
            const student = students.get(row.studentId);
            const exam = type === "cbt"
                ? examNames.get(String(row.examTypeId)) || row.examTypeId || "CBT Examination"
                : resultsSubjectNames.get(row.subjectId) || "Quiz";

            return {
                ...row,
                key: `${type}:${row.$id}`,
                type,
                exam: String(exam),
                topic: type === "quiz" ? topicNames.get(row.topicId) || "" : "",
                studentName: student?.fullName || "Unknown Student",
                studentEmail: student?.email || "",
                studentDepartment: student?.department || "",
                time: new Date(row.completedAt || row.startedAt || row.$createdAt || 0).getTime() || 0
            };
        };

        resultsAll = [
            ...cbt.map(row => enrich(row, "cbt")),
            ...quiz.map(row => enrich(row, "quiz"))
        ].sort((a, b) => b.time - a.time);

        resultsBreakdowns = new Map();
        resultsPending = new Map();
        resultsFailed = new Set();
        resultsCurrentPage = 1;

        updateResultsStatistics();
        applyResultsFilters();

        if (warnings.length) {
            showResultsMessage(`Loaded, but these could not be read: ${warnings.join(", ")}.`, "error");
        } else {
            showResultsMessage(
                resultsAll.length ? "" : "No attempts have been recorded yet.",
                "empty"
            );
        }
    } catch (error) {
        console.error("Unable to load results:", error);
        resultsAll = [];
        updateResultsStatistics();
        applyResultsFilters();
        showResultsMessage("Unable to load results. Please refresh the page or try again.", "error");
    } finally {
        resultsLoading = false;
        setResultsLoading(false);
    }
}


async function fetchAllResultsRows(tableId, extraQueries = []) {
    const rows = [];
    let cursor = null;

    while (true) {
        const queries = [...extraQueries, Query.limit(100)];
        if (cursor) queries.push(Query.cursorAfter(cursor));

        const response = await withResultsRetry(() =>
            tablesDB.listRows(DATABASE_ID, tableId, queries));
        const batch = response.rows || [];
        rows.push(...batch);

        if (batch.length < 100) return rows;
        cursor = batch[batch.length - 1].$id;
    }
}


/* Waits and retries when Appwrite's rate limit is reached. */
async function withResultsRetry(task) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await task();
        } catch (error) {
            if (error?.code !== 429 || attempt >= 5) throw error;
            await new Promise(resolve => setTimeout(resolve, attempt * 2000));
        }
    }
}


/* ---------- per-subject CBT scores ---------- */

/* Loads saved answers only for the attempts that need them. */
async function loadResultsBreakdowns(attempts) {
    const cache = resultsBreakdowns;
    const pending = resultsPending;
    const wanted = attempts.filter(a => a.type === "cbt" && !cache.has(a.$id));
    const fresh = wanted.filter(a => !pending.has(a.$id));

    for (let start = 0; start < fresh.length; start += 10) {
        const ids = fresh.slice(start, start + 10).map(a => a.$id);

        const request = fetchAllResultsRows(CBT_ANSWERS_TABLE_ID, [Query.equal("attemptId", ids)])
            .then(answers => {
                ids.forEach(id => {
                    cache.set(id, summariseResultsAnswers(answers.filter(a => a.attemptId === id)));
                    resultsFailed.delete(id);
                });
            })
            .catch(error => {
                console.error("Unable to load subject scores:", error);
                ids.forEach(id => resultsFailed.add(id));
            })
            .finally(() => {
                ids.forEach(id => pending.delete(id));
                if (cache === resultsBreakdowns) refreshResultsSubjectCells();
            });

        ids.forEach(id => pending.set(id, request));
    }

    await Promise.all(wanted.map(a => pending.get(a.$id)));
}


function summariseResultsAnswers(answers) {
    const subjects = new Map();
    const seen = new Set();

    answers.forEach(answer => {
        if (answer.questionId && seen.has(answer.questionId)) return;
        seen.add(answer.questionId);

        const id = answer.subjectId || "";
        if (!subjects.has(id)) {
            subjects.set(id, {
                name: resultsSubjectNames.get(id) || "Unknown subject",
                correct: 0, total: 0, unanswered: 0
            });
        }
        const subject = subjects.get(id);
        subject.total++;
        if (answer.isCorrect) subject.correct++;
        if (!String(answer.studentAnswer ?? "").trim()) subject.unanswered++;
    });

    return [...subjects.values()].sort((a, b) => a.name.localeCompare(b.name));
}


/* ---------- scores and filters ---------- */

function resultsStatus(attempt) {
    const status = String(attempt.status || "").toLowerCase().trim();
    return status === "passed" || status === "failed" ? "completed" : status;
}

function resultsPercentage(attempt) {
    const value = attempt.percentage;
    if (value === null || value === undefined || value === "") return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
}

/* JAMB is shown over 400, matching the student CBT page. */
function resultsScoreText(attempt) {
    if (resultsStatus(attempt) !== "completed") return "-";
    const total = Number(attempt.totalQuestions) || 0;
    const correct = Number(attempt.correctAnswers) || 0;

    if (attempt.type === "cbt" && /jamb|utme/i.test(attempt.exam) && total) {
        return `${Math.round(correct * 400 / total)}/400`;
    }
    return `${correct}/${total}`;
}

function resultsPercentText(attempt) {
    const value = resultsPercentage(attempt);
    return value === null || resultsStatus(attempt) !== "completed" ? "" : `${value.toFixed(1)}%`;
}

function resultsStatusText(attempt) {
    if (resultsStatus(attempt) === "in_progress") return "In Progress";
    const percentage = resultsPercentage(attempt);
    if (resultsStatus(attempt) !== "completed" || percentage === null) return "Unknown";
    const passed = attempt.type === "quiz" && attempt.status
        ? attempt.status === "passed"
        : percentage >= RESULTS_PASS_MARK;
    return passed ? "Passed" : "Failed";
}

function resultsLocalDate(time) {
    if (!time) return "";
    const d = new Date(time);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function resultsDateText(time) {
    return time
        ? new Date(time).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
        : "-";
}


function applyResultsFilters() {
    const search = (resultsEl("resultsSearch")?.value || "").trim().toLowerCase();
    const department = (resultsEl("departmentFilter")?.value || "").toLowerCase();
    const status = resultsEl("statusFilter")?.value || "";
    const date = resultsEl("resultsDateFilter")?.value || "";

    resultsFiltered = resultsAll.filter(a =>
        (resultsType === "all" || a.type === resultsType) &&
        (!search || `${a.studentName} ${a.studentEmail}`.toLowerCase().includes(search)) &&
        (!department || a.studentDepartment.toLowerCase() === department) &&
        (!status || resultsStatus(a) === status) &&
        (!date || resultsLocalDate(a.time) === date));

    resultsCurrentPage = Math.min(resultsCurrentPage, resultsTotalPages());
    renderResultsTable();
}

function resultsTotalPages() {
    return Math.max(1, Math.ceil(resultsFiltered.length / RESULTS_PAGE_SIZE));
}


function updateResultsStatistics() {
    const attempts = resultsAll.filter(a => resultsType === "all" || a.type === resultsType);
    const scores = attempts
        .filter(a => resultsStatus(a) === "completed")
        .map(resultsPercentage)
        .filter(value => value !== null && value >= 0 && value <= 100);
    const percent = value => `${value.toFixed(1)}%`;
    const set = (id, value) => { if (resultsEl(id)) resultsEl(id).textContent = value; };

    set("totalAttempts", attempts.length.toLocaleString());
    set("uniqueStudents", new Set(attempts.map(a => a.studentId).filter(Boolean)).size.toLocaleString());
    set("averageScore", scores.length ? percent(scores.reduce((s, v) => s + v, 0) / scores.length) : "-");
    set("highestScore", scores.length ? percent(Math.max(...scores)) : "-");
    set("passRate", scores.length ? percent(scores.filter(v => v >= RESULTS_PASS_MARK).length * 100 / scores.length) : "-");
    set("inProgressAttempts", attempts.filter(a => resultsStatus(a) === "in_progress").length.toLocaleString());
}


/* ---------- table ---------- */

function resultsNode(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function resultsButton(action, key, icon, label) {
    const button = resultsNode("button", `results-action results-action-${action}`);
    button.type = "button";
    button.dataset.action = action;
    button.dataset.key = key;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.disabled = resultsBusy;
    button.appendChild(resultsNode("i", `fa-solid ${icon}`));
    return button;
}

function resultsStatusBadge(attempt) {
    const text = resultsStatusText(attempt);
    return resultsNode("span", `results-status ${text.toLowerCase().replace(" ", "-")}`, text);
}


function fillResultsSubjects(container, attempt) {
    container.replaceChildren();

    if (attempt.type === "quiz") {
        const chip = resultsNode("span", "results-chip", attempt.topic ? `${attempt.exam}: ${attempt.topic}` : attempt.exam);
        container.appendChild(chip);
        return;
    }

    const subjects = resultsBreakdowns.get(attempt.$id);

    if (!subjects) {
        container.appendChild(resultsNode("span", "results-muted",
            resultsFailed.has(attempt.$id) ? "Could not load scores" : "Loading scores..."));
        return;
    }
    if (!subjects.length) {
        container.appendChild(resultsNode("span", "results-muted", "No saved answers"));
        return;
    }
    subjects.forEach(subject => {
        const chip = resultsNode("span", "results-chip");
        chip.append(
            resultsNode("span", "", subject.name),
            resultsNode("b", "", `${subject.correct}/${subject.total}`));
        container.appendChild(chip);
    });
}


function refreshResultsSubjectCells() {
    document.querySelectorAll("#resultsTableBody [data-subjects-for]").forEach(container => {
        const attempt = resultsAll.find(a => a.key === container.dataset.subjectsFor);
        if (attempt) fillResultsSubjects(container, attempt);
    });
    const open = resultsAll.find(a => a.key === resultsOpenKey);
    if (open) renderResultsDetailSubjects(open);
}


function renderResultsTable() {
    const tbody = resultsEl("resultsTableBody");
    if (!tbody) return;
    tbody.replaceChildren();

    const start = (resultsCurrentPage - 1) * RESULTS_PAGE_SIZE;
    const page = resultsFiltered.slice(start, start + RESULTS_PAGE_SIZE);

    if (!page.length) {
        const row = resultsNode("tr");
        const cell = resultsNode("td", "", "No matching attempts found.");
        cell.colSpan = 7;
        row.appendChild(cell);
        tbody.appendChild(row);
    }

    page.forEach(attempt => {
        const row = resultsNode("tr");
        const cell = (label, ...children) => {
            const td = resultsNode("td");
            td.dataset.label = label;
            const inner = resultsNode("div", "results-cell");
            inner.append(...children);
            td.appendChild(inner);
            row.appendChild(td);
        };

        cell("Student",
            resultsNode("strong", "", attempt.studentName),
            resultsNode("small", "", [attempt.studentEmail, attempt.studentDepartment].filter(Boolean).join(" · ") || "No details"));

        cell("Type",
            resultsNode("span", `results-type ${attempt.type}`, attempt.type === "cbt" ? "CBT" : "Quiz"),
            resultsNode("small", "", attempt.exam));

        const subjects = resultsNode("div", "results-chips");
        subjects.dataset.subjectsFor = attempt.key;
        fillResultsSubjects(subjects, attempt);
        cell("Subjects & scores", subjects);

        cell("Total score",
            resultsNode("b", "results-score", resultsScoreText(attempt)),
            resultsNode("small", "", resultsPercentText(attempt)));

        cell("Date", resultsNode("span", "", resultsDateText(attempt.time)));
        cell("Status", resultsStatusBadge(attempt));

        const actions = resultsNode("div", "results-actions");
        actions.appendChild(resultsButton("view", attempt.key, "fa-eye", "View result"));
        if (attempt.type === "cbt") {
            actions.appendChild(resultsButton("delete", attempt.key, "fa-trash", "Delete CBT attempt"));
        }
        cell("Actions", actions);

        tbody.appendChild(row);
    });

    updateResultsControls();
    loadResultsBreakdowns(page);
}


function updateResultsControls() {
    const total = resultsFiltered.length;
    const start = (resultsCurrentPage - 1) * RESULTS_PAGE_SIZE;

    resultsEl("resultsPaginationInfo").textContent = total
        ? `Showing ${start + 1}–${Math.min(start + RESULTS_PAGE_SIZE, total)} of ${total} attempts`
        : "No attempts to show";
    resultsEl("resultsPageNumber").textContent = `Page ${resultsCurrentPage} of ${resultsTotalPages()}`;
    resultsEl("previousResultsPage").disabled = resultsCurrentPage <= 1;
    resultsEl("nextResultsPage").disabled = resultsCurrentPage >= resultsTotalPages();
    resultsEl("downloadResultsPdfBtn").disabled = resultsBusy || !total;
    resultsEl("clearCbtAttemptsBtn").disabled = resultsBusy || !resultsAll.some(a => a.type === "cbt");
}


/* ---------- delete ---------- */

async function deleteCbtAttemptRows(attemptId) {
    const remove = (tableId, rowId) => withResultsRetry(async () => {
        try {
            await tablesDB.deleteRow({ databaseId: DATABASE_ID, tableId, rowId });
        } catch (error) {
            if (error?.code !== 404) throw error;   // already gone
        }
    });

    const answers = await fetchAllResultsRows(CBT_ANSWERS_TABLE_ID, [Query.equal("attemptId", attemptId)]);

    for (let i = 0; i < answers.length; i += 5) {
        await Promise.all(answers.slice(i, i + 5).map(a => remove(CBT_ANSWERS_TABLE_ID, a.$id)));
    }

    // The attempt goes last, so a failure above can simply be retried.
    await remove(CBT_ATTEMPTS_TABLE_ID, attemptId);
}


function resultsDeleteError(error) {
    return error?.code === 401 || error?.code === 403
        ? "Appwrite refused the delete. Give the admin Delete permission on the CBT attempts and CBT answers tables."
        : error?.message || "Unknown error.";
}


async function deleteOneCbtAttempt(attempt) {
    if (resultsBusy) return;

    const confirmed = await confirmResultsAction({
        title: "Delete CBT attempt?",
        text: `${attempt.studentName}'s ${attempt.exam} attempt (${resultsDateText(attempt.time)}) and its answers will be permanently deleted.`,
        button: "Delete attempt"
    });
    if (!confirmed) return;

    setResultsBusy(true);
    showResultsMessage("Deleting attempt...", "loading");

    try {
        await deleteCbtAttemptRows(attempt.$id);
        resultsAll = resultsAll.filter(a => a.key !== attempt.key);
        closeResultsDetail();
        showResultsMessage("CBT attempt deleted.", "success");
    } catch (error) {
        console.error("Unable to delete attempt:", error);
        showResultsMessage(`Could not delete the attempt. ${resultsDeleteError(error)}`, "error");
    } finally {
        setResultsBusy(false);
    }
}


async function clearAllCbtAttempts() {
    if (resultsBusy) return;
    const attempts = resultsAll.filter(a => a.type === "cbt");
    if (!attempts.length) return;

    const running = attempts.filter(a => resultsStatus(a) === "in_progress").length;
    const confirmed = await confirmResultsAction({
        title: "Clear ALL CBT attempts?",
        text: `This permanently deletes all ${attempts.length} CBT attempts and their answers, not just the ones shown by your filters.` +
            (running ? ` ${running} are still in progress.` : "") +
            " Quiz attempts are not affected. Download a PDF first if you need a copy.",
        button: "Clear all",
        word: "DELETE"
    });
    if (!confirmed) return;

    setResultsBusy(true);
    let done = 0;
    let failed = 0;
    let lastError = null;

    for (const attempt of attempts) {
        showResultsMessage(`Deleting ${done + failed + 1} of ${attempts.length}. Keep this page open...`, "loading");
        try {
            await deleteCbtAttemptRows(attempt.$id);
            resultsAll = resultsAll.filter(a => a.key !== attempt.key);
            done++;
        } catch (error) {
            console.error("Unable to delete attempt:", attempt.$id, error);
            failed++;
            lastError = error;
            // A permission error will repeat for every row, so stop.
            if (error?.code === 401 || error?.code === 403) break;
        }
    }

    setResultsBusy(false);
    showResultsMessage(
        lastError
            ? `Deleted ${done} of ${attempts.length} CBT attempts. ${resultsDeleteError(lastError)}`
            : `All ${done} CBT attempts were deleted.`,
        lastError ? "error" : "success");
}


function setResultsBusy(busy) {
    resultsBusy = busy;
    resultsEl("refreshResultsBtn").disabled = busy;
    updateResultsStatistics();
    applyResultsFilters();
}


function confirmResultsAction({ title, text, button, word }) {
    return new Promise(resolve => {
        const dialog = resultsNode("dialog", "results-confirm");
        const form = resultsNode("form");
        form.method = "dialog";
        form.append(resultsNode("h3", "", title), resultsNode("p", "", text));

        const ok = resultsNode("button", "results-btn results-btn-danger", button);
        ok.value = "ok";

        if (word) {
            const label = resultsNode("label", "", `Type ${word} to confirm`);
            const input = resultsNode("input");
            input.autocomplete = "off";
            input.addEventListener("input", () => { ok.disabled = input.value.trim() !== word; });
            label.appendChild(input);
            form.appendChild(label);
            ok.disabled = true;
        }

        const cancel = resultsNode("button", "results-btn", "Cancel");
        cancel.value = "cancel";
        cancel.formNoValidate = true;

        const actions = resultsNode("div", "results-confirm-actions");
        actions.append(cancel, ok);
        form.appendChild(actions);
        dialog.appendChild(form);
        document.body.appendChild(dialog);

        dialog.addEventListener("close", () => {
            resolve(dialog.returnValue === "ok");
            dialog.remove();
        });
        dialog.showModal();
    });
}


/* ---------- detail view ---------- */

function openResultsDetail(attempt) {
    closeResultsDetail();
    resultsOpenKey = attempt.key;

    const modal = resultsNode("dialog", "results-detail");
    modal.id = "resultsDetailModal";

    const header = resultsNode("header");
    const heading = resultsNode("div");
    heading.append(
        resultsNode("small", "", attempt.type === "cbt" ? "CBT result" : "Quiz result"),
        resultsNode("h2", "", attempt.studentName),
        resultsNode("p", "", [attempt.studentEmail, attempt.studentDepartment].filter(Boolean).join(" · ")));
    const close = resultsNode("button", "results-detail-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", closeResultsDetail);
    header.append(heading, close);

    const hero = resultsNode("div", "results-detail-hero");
    hero.append(
        resultsNode("strong", "", resultsScoreText(attempt)),
        resultsNode("span", "", resultsPercentText(attempt)),
        resultsStatusBadge(attempt));

    const facts = resultsNode("dl");
    const fact = (name, value) => {
        const box = resultsNode("div");
        box.append(resultsNode("dt", "", name), resultsNode("dd", "", String(value)));
        facts.appendChild(box);
    };
    const when = value => value ? new Date(value).toLocaleString("en-GB") : "Not available";

    fact(attempt.type === "cbt" ? "Examination" : "Subject", attempt.exam);
    if (attempt.type === "quiz") fact("Topic", attempt.topic || "Not available");
    fact("Correct answers", attempt.correctAnswers ?? 0);
    fact("Wrong answers", attempt.wrongAnswers ?? 0);
    fact("Unanswered", attempt.unanswered ?? 0);
    fact("Total questions", attempt.totalQuestions ?? 0);
    fact("Started", when(attempt.startedAt || attempt.$createdAt));
    fact("Completed", when(attempt.completedAt));

    const subjects = resultsNode("div", "results-detail-subjects");
    subjects.id = "resultsDetailSubjects";

    modal.append(header, hero, subjects, facts);
    modal.addEventListener("click", event => { if (event.target === modal) closeResultsDetail(); });
    modal.addEventListener("close", () => { if (modal.isConnected) closeResultsDetail(); });
    document.body.appendChild(modal);

    renderResultsDetailSubjects(attempt);
    modal.showModal();
    loadResultsBreakdowns([attempt]);
}


function renderResultsDetailSubjects(attempt) {
    const box = resultsEl("resultsDetailSubjects");
    if (!box || attempt.type !== "cbt") return;
    box.replaceChildren(resultsNode("h3", "", "Scores per subject"));

    const subjects = resultsBreakdowns.get(attempt.$id);
    if (!subjects?.length) {
        box.appendChild(resultsNode("p", "results-muted",
            subjects ? "No saved answers for this attempt." :
            resultsFailed.has(attempt.$id) ? "Could not load scores." : "Loading scores..."));
        return;
    }

    subjects.forEach(subject => {
        const percent = Math.round(subject.correct * 100 / subject.total);
        const item = resultsNode("div", "results-subject");
        const bar = resultsNode("div", "results-bar");
        const fill = resultsNode("span", percent >= RESULTS_PASS_MARK ? "pass" : "fail");
        fill.style.width = `${percent}%`;
        bar.appendChild(fill);
        item.append(
            resultsNode("strong", "", subject.name),
            resultsNode("b", "", `${subject.correct}/${subject.total} (${percent}%)`),
            bar);
        box.appendChild(item);
    });
}


function closeResultsDetail() {
    resultsOpenKey = null;
    const modal = resultsEl("resultsDetailModal");
    if (modal) modal.remove();
}


/* ---------- PDF ---------- */

/* The built-in PDF fonts only cover Latin text, so accents such as ọ become o. */
function resultsPdfText(value) {
    return String(value ?? "")
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[\u2013\u2014]/g, "-")
        .replace(/₦/g, "NGN ")
        .replace(/\s+/g, " ")
        .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
}


async function downloadResultsPdf() {
    if (resultsBusy || !resultsFiltered.length) return;
    if (!window.PDFLib) {
        showResultsMessage("The PDF tool did not load. Check your connection and reload the page.", "error");
        return;
    }

    const rows = [...resultsFiltered];
    setResultsBusy(true);
    showResultsMessage(`Preparing PDF of ${rows.length} attempts...`, "loading");

    try {
        await loadResultsBreakdowns(rows);
        if (rows.some(a => a.type === "cbt" && !resultsBreakdowns.has(a.$id))) {
            throw new Error("Some subject scores could not be loaded.");
        }

        const bytes = await buildResultsPdf(rows);
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
        link.download = `aplus-results-${resultsLocalDate(Date.now())}.pdf`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        showResultsMessage("PDF downloaded.", "success");
    } catch (error) {
        console.error("Unable to create PDF:", error);
        showResultsMessage(`Could not create the PDF. ${error.message || ""}`, "error");
    } finally {
        setResultsBusy(false);
    }
}


async function buildResultsPdf(attempts) {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

    const width = 842, height = 595, margin = 30, size = 8, line = 11;   // A4 landscape
    const maroon = rgb(0.55, 0, 0), grey = rgb(0.4, 0.4, 0.4), black = rgb(0.1, 0.1, 0.1);
    const columns = [
        ["Student", 150], ["Type", 32], ["Examination", 90], ["Subjects and scores", 260],
        ["Total", 75], ["Date", 62], ["Status", 113]
    ];

    const wrap = (value, maxWidth, useFont) => {
        const lines = [];
        let current = "";
        resultsPdfText(value).split(" ").forEach(word => {
            const next = current ? `${current} ${word}` : word;
            if (useFont.widthOfTextAtSize(next, size) <= maxWidth) { current = next; return; }
            if (current) lines.push(current);
            current = "";
            for (const character of word) {       // break very long words
                if (useFont.widthOfTextAtSize(current + character, size) > maxWidth) {
                    lines.push(current);
                    current = "";
                }
                current += character;
            }
        });
        lines.push(current);
        return lines;
    };

    let page, y;
    const header = () => {
        page = pdf.addPage([width, height]);
        y = height - margin;
        page.drawText("Aplus Tutors - Student Results", { x: margin, y: y - 14, size: 15, font: bold, color: maroon });
        page.drawText(`${attempts.length} attempts, generated ${resultsDateText(Date.now())}`,
            { x: margin, y: y - 28, size: 8, font, color: grey });
        y -= 38;
        page.drawRectangle({ x: margin, y: y - 18, width: width - margin * 2, height: 18, color: maroon });
        let x = margin;
        columns.forEach(([title, w]) => {
            page.drawText(title, { x: x + 4, y: y - 12, size, font: bold, color: rgb(1, 1, 1) });
            x += w;
        });
        y -= 18;
    };
    header();

    attempts.forEach(attempt => {
        const subjects = attempt.type === "cbt"
            ? (resultsBreakdowns.get(attempt.$id) || []).map(s => `${s.name}: ${s.correct}/${s.total}`)
            : [attempt.topic || attempt.exam];
        const values = [
            [attempt.studentName, attempt.studentEmail],
            [attempt.type === "cbt" ? "CBT" : "Quiz"],
            [attempt.exam],
            subjects.length ? subjects : ["No saved answers"],
            [resultsScoreText(attempt), resultsPercentText(attempt)],
            [resultsDateText(attempt.time)],
            [resultsStatusText(attempt)]
        ];
        const cells = values.map((parts, i) =>
            parts.filter(Boolean).flatMap(part => wrap(part, columns[i][1] - 8, font)));
        const rowHeight = Math.max(...cells.map(c => c.length)) * line + 6;

        if (y - rowHeight < margin) header();

        let x = margin;
        cells.forEach((cell, i) => {
            cell.forEach((text, n) =>
                page.drawText(text, { x: x + 4, y: y - 11 - n * line, size, font, color: black }));
            x += columns[i][1];
        });
        y -= rowHeight;
        page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });
    });

    pdf.getPages().forEach((p, i, all) =>
        p.drawText(`Page ${i + 1} of ${all.length}`, { x: width - margin - 55, y: 14, size: 8, font, color: grey }));

    return pdf.save();
}


/* ---------- page state ---------- */

function setResultsLoading(isLoading) {
    const refresh = resultsEl("refreshResultsBtn");
    if (refresh) {
        refresh.disabled = isLoading;
        refresh.innerHTML = isLoading
            ? '<i class="fa-solid fa-spinner fa-spin"></i> Loading...'
            : '<i class="fa-solid fa-rotate"></i> Refresh';
    }
    if (resultsEl("pageLoader")) resultsEl("pageLoader").style.display = isLoading ? "flex" : "none";
}

function showResultsMessage(message, type = "info") {
    const box = resultsEl("resultsMessage");
    if (!box) return;
    box.textContent = message;
    box.dataset.type = type;
}
