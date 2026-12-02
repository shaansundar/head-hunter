import { getSetting, openHumanTask, setSetting } from "@hh/db";

/** Asks the owner to sign in to a site again (a `login` human task). */
export function loginTask(site: string) {
  return openHumanTask({
    kind: "login",
    prompt: `Your ${site} session expired. Run \`pnpm hh browser:login ${site}\` on the Mac and sign in again.`,
    widget: {
      type: "single_select",
      options: [
        { value: "done", label: "Signed in again" },
        { value: "skip", label: "Stop using this site" },
      ],
    },
    expiresInMinutes: 3 * 24 * 60,
    priority: "normal",
  });
}

/** Marks a site's session expired (found signed out mid-task) and asks the owner to sign in again, once. */
export async function expireSession(site: string) {
  const sessions = await getSetting("browser_sessions");
  const s = sessions[site];
  if (!s || s.status === "expired") return;
  sessions[site] = { ...s, status: "expired", lastCheckAt: new Date().toISOString() };
  await setSetting("browser_sessions", sessions);
  if (s.status === "ok") await loginTask(site);
}

/** Records a session as signed in, after a task found it working (e.g. the questionnaire read the owner's profile). */
export async function markSessionOk(site: string, urls: { loginUrl: string; checkUrl: string }, at = new Date()) {
  const sessions = await getSetting("browser_sessions");
  const s = sessions[site] ?? urls;
  sessions[site] = { ...s, status: "ok", lastOkAt: at.toISOString(), lastCheckAt: at.toISOString() };
  await setSetting("browser_sessions", sessions);
}
