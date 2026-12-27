"use strict";

const ONLINE_PRESENCE_TABLE = "6b2ffba300324b30184e";
const ONLINE_ACTIVITY_TABLE = "6b2ffba300324b30184e";
const ONLINE_WINDOW_MS = 90000;    // silent for longer than this = offline

let onlineStudents = [];
let onlinePresence = new Map();
let onlineBusy = false;
let onlineStarted = false;

const onlineEl = id => document.getElementById(id);

document.addEventListener("aplusAuthReady", async event => {
    if (onlineStarted) return;
    onlineStarted = true;

    if (String(event.detail.user?.role || "").toLowerCase() !== "admin") {
        onlineEl("onlineUpdated").textContent = "Administrator access could not be verified.";
        hideOnlineLoader();
        return;
    }

    onlineEl("onlineSearch").addEventListener("input", renderOnline);
    onlineEl("onlineFilter").addEventListener("change", renderOnline);
    onlineEl("onlineRefreshBtn").addEventListener("click", () => loadOnline(true));
    onlineEl("activityClose").addEventListener("click", () => onlineEl("activityDialog").close());

    await loadOnline(true);
    hideOnlineLoader();
    setInterval(() => { if (!document.hidden) loadOnline(false); }, 15000);
});

function hideOnlineLoader() {
    if (onlineEl("pageLoader")) onlineEl("pageLoader").style.display = "none";
}

async function fetchOnlineRows(tableId) {
    const rows = [];
    let cursor = null;

    while (true) {
        const queries = [Query.limit(100)];
        if (cursor) queries.push(Query.cursorAfter(cursor));
        const batch = (await tablesDB.listRows(DATABASE_ID, tableId, queries)).rows || [];
        rows.push(...batch);
        if (batch.length < 100) return rows;
        cursor = batch[batch.length - 1].$id;
    }
}

async function loadOnline(includeStudents) {
    if (onlineBusy) return;
    onlineBusy = true;

    try {
        if (includeStudents || !onlineStudents.length) {
            onlineStudents = (await fetchOnlineRows(USERS_TABLE_ID))
                .filter(user => String(user.role || "").toLowerCase() === "student");
        }
        onlinePresence = new Map((await fetchOnlineRows(ONLINE_PRESENCE_TABLE)).map(row => [row.userId, row]));
        renderOnline();
        onlineEl("onlineUpdated").textContent =
            `Updated ${new Date().toLocaleTimeString("en-GB")}. Refreshes every 15 seconds.`;
    } catch (error) {
        console.error("Unable to load online students:", error);
        onlineEl("onlineUpdated").textContent =
            "Unable to load. Check the student_presence table and its Read permission.";
    } finally {
        onlineBusy = false;
    }
}

function onlineState(student) {
    const row = onlinePresence.get(student.userId) || onlinePresence.get(student.$id);
    const seen = row ? new Date(row.lastSeen).getTime() : 0;
    const live = Boolean(row?.online) && Date.now() - seen < ONLINE_WINDOW_MS;
    const state = !live ? "offline" : row.activity.startsWith("Away") ? "away" : "active";
    return { row, seen, state };
}

function onlineAgo(time) {
    if (!time) return "Never seen";
    const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
    if (seconds < 60) return "Just now";
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
    return new Date(time).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function onlineNode(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function renderOnline() {
    const all = onlineStudents.map(student => ({ student, ...onlineState(student) }));
    const live = all.filter(item => item.state !== "offline");
    const starts = text => live.filter(item => item.row.activity.startsWith(text)).length;

    onlineEl("countOnline").textContent = live.length;
    onlineEl("countCbt").textContent = starts("Taking CBT");
    onlineEl("countQuiz").textContent = starts("Taking a quiz");
    onlineEl("countAway").textContent = starts("Away");

    const search = onlineEl("onlineSearch").value.trim().toLowerCase();
    const filter = onlineEl("onlineFilter").value;
    const shown = all
        .filter(item =>
            (filter === "all" || (filter === "offline") === (item.state === "offline")) &&
            `${item.student.fullName || ""} ${item.student.email || ""}`.toLowerCase().includes(search))
        .sort((a, b) => b.seen - a.seen);

    const list = onlineEl("onlineList");
    list.replaceChildren();
    if (!shown.length) {
        list.appendChild(onlineNode("p", "online-empty", "No students to show."));
        return;
    }

    shown.forEach(({ student, row, seen, state }) => {
        const card = onlineNode("article", `online-card ${state}`);
        const who = onlineNode("div", "online-who");
        who.append(
            onlineNode("strong", "", student.fullName || "Unknown student"),
            onlineNode("small", "", [student.email, student.department].filter(Boolean).join(" · ")));

        const doing = onlineNode("div", "online-doing");
        doing.append(
            onlineNode("span", "", state === "offline" ? (row ? `Last: ${row.activity}` : "No activity yet") : row.activity),
            onlineNode("small", "", onlineAgo(seen)));

        const button = onlineNode("button", "", "History");
        button.type = "button";
        button.addEventListener("click", () => showActivity(student));

        card.append(onlineNode("i", "online-dot"), who, doing, button);
        card.firstChild.title = state;
        list.appendChild(card);
    });
}

async function showActivity(student) {
    const list = onlineEl("activityList");
    onlineEl("activityTitle").textContent = student.fullName || "Student";
    list.replaceChildren(onlineNode("li", "", "Loading..."));
    onlineEl("activityDialog").showModal();

    const userId = onlinePresence.has(student.$id) ? student.$id : student.userId || student.$id;

    try {
        const response = await tablesDB.listRows(DATABASE_ID, ONLINE_ACTIVITY_TABLE, [
            Query.equal("userId", userId), Query.orderDesc("$createdAt"), Query.limit(50)
        ]);
        const items = (response.rows || []).map(row => {
            const item = onlineNode("li");
            item.append(
                onlineNode("span", "", row.activity),
                onlineNode("small", "", new Date(row.$createdAt).toLocaleString("en-GB")));
            return item;
        });
        list.replaceChildren(...(items.length ? items : [onlineNode("li", "", "No activity recorded yet.")]));
    } catch (error) {
        console.error("Unable to load history:", error);
        list.replaceChildren(onlineNode("li", "", "Unable to load history."));
    }
}
