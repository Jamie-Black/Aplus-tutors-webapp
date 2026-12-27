"use strict";

/* Include on student pages, after appwrite.js and BEFORE guard.js.
   Reports the student's current page and activity to the admin. */
(function () {
    const PRESENCE_TABLE = "student_presence";
    const ACTIVITY_TABLE = "student_activity";
    const BEAT_MS = 30000;

    let userId = "";
    let lastActivity = "";
    let lastSent = 0;
    let sending = false;

    function currentActivity() {
        const shown = id => {
            const node = document.getElementById(id);
            return Boolean(node) && !node.classList.contains("d-none") && node.offsetParent !== null;
        };

        if (document.getElementById("studentQuizPage")?.classList.contains("quiz-fullscreen")) {
            return "Taking a quiz";
        }
        if (shown("studentCbtQuestionScreen")) {
            const progress = document.getElementById("studentCbtQuestionNumber")?.textContent.trim();
            return progress ? `Taking CBT exam: ${progress}` : "Taking CBT exam";
        }
        if (shown("studentCbtResultsScreen")) return "Viewing CBT results";

        return `Viewing ${document.title.split("|")[0].trim() || "a page"}`;
    }

    async function send(online) {
        if (!userId || sending) return;

        const activity = document.hidden ? "Away (tab in background)" : currentActivity();
        const changed = activity !== lastActivity;
        if (online && !changed && Date.now() - lastSent < BEAT_MS) return;

        sending = true;
        const data = {
            userId,
            page: location.pathname.split("/").pop() || "index.html",
            activity: activity.slice(0, 200),
            lastSeen: new Date().toISOString(),
            online
        };

        try {
            try {
                await tablesDB.updateRow({ databaseId: DATABASE_ID, tableId: PRESENCE_TABLE, rowId: userId, data });
            } catch (error) {
                if (error?.code !== 404) throw error;
                await tablesDB.createRow({ databaseId: DATABASE_ID, tableId: PRESENCE_TABLE, rowId: userId, data });
            }
            lastSent = Date.now();

            // History: one row per change. Question numbers are not logged separately.
            const summary = activity.split(":")[0];
            if (online && changed && summary !== lastActivity.split(":")[0]) {
                await tablesDB.createRow({
                    databaseId: DATABASE_ID,
                    tableId: ACTIVITY_TABLE,
                    rowId: Appwrite.ID.unique(),
                    data: { userId, activity: summary.slice(0, 200), page: data.page },
                    permissions: [Appwrite.Permission.read(Appwrite.Role.user(userId))]
                });
            }
            lastActivity = activity;
        } catch (error) {
            console.warn("Presence update failed:", error);   // never disturbs the student
        } finally {
            sending = false;
        }
    }

    document.addEventListener("aplusAuthReady", event => {
        if (userId) return;
        userId = event.detail.authUser.$id;
        send(true);
        setInterval(() => send(true), 5000);
        document.addEventListener("visibilitychange", () => send(true));
        window.addEventListener("pagehide", () => { sending = false; send(false); });
    });
})();
