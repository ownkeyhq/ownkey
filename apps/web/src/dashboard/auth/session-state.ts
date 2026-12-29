import { takeCode } from "@ownkey/embed";
import { useSyncExternalStore } from "react";
import { readConfig } from "../../shared/config.ts";
import { ApiError, errorText } from "../../shared/errors.ts";
import { type LinkAccount, type Me, me, op, session } from "../api.ts";

export const signupEnabled = !import.meta.env.SSR && readConfig().signup_enabled === true;
const returnKey = "ownkey.return";
const roleKey = "ownkey.role";

export type Notice = "expired" | "ended" | null;
type SessionState =
  | { kind: "checking"; role: Me["role"] | undefined }
  | { kind: "signedOut"; notice: Notice }
  | {
      kind: "confirm";
      account: LinkAccount;
      signingUp: boolean;
      answer: (confirmed: boolean) => void;
    }
  | { kind: "signedIn"; user: Me }
  | { kind: "error"; message: string };

let started = false;
// A sign-in code in the address replaces the session, so reads wait for its exchange.
const exchanging = !import.meta.env.SSR && takeCode(location.href) !== null;
let state: SessionState = { kind: "checking", role: exchanging ? undefined : lastRole() };
const listeners = new Set<() => void>();

/** The role last signed in with in this browser, to draw the dashboard before the check ends. */
function lastRole() {
  if (import.meta.env.SSR) return;
  try {
    const role = localStorage.getItem(roleKey);
    return (["owner", "admin", "support"] as const).find((value) => value === role);
  } catch {}
}

function rememberRole(role: Me["role"] | null) {
  try {
    if (role === null) localStorage.removeItem(roleKey);
    else localStorage.setItem(roleKey, role);
  } catch {}
}

function setState(next: SessionState) {
  state = next;
  if (next.kind === "signedIn") rememberRole(next.user.role);
  else if (next.kind === "signedOut") rememberRole(null);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function mayRead() {
  return state.kind === "signedIn" || (state.kind === "checking" && !exchanging);
}

export function useSession() {
  return useSyncExternalStore(subscribe, () => state);
}

export function isSignupPath(path: string) {
  const normalized = path.replace(/\/$/, "");
  return normalized === "/signup" || normalized === "/signup/confirm";
}

function validReturnPath(path: string) {
  return /^\/(?![/\\])/.test(path) && new URL(path, location.origin).origin === location.origin;
}

export function rememberReturnPath(path: string | null = location.pathname + location.search) {
  try {
    if (path !== null && validReturnPath(path)) localStorage.setItem(returnKey, path);
    else localStorage.removeItem(returnKey);
  } catch {}
}

export function endExpiredSession() {
  if (state.kind !== "signedIn") return false;
  rememberReturnPath();
  setState({ kind: "signedOut", notice: "ended" });
  return true;
}

async function stopPushOnThisDevice() {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await subscription.unsubscribe();
  const { devices } = await op("notifications.getSettings", {});
  const device = devices.find((item) => item.endpoint === subscription.endpoint);
  if (device) await op("notifications.removeDevice", { device: device.id });
}

export async function signOut(clearCache: () => void) {
  await Promise.race([
    stopPushOnThisDevice().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  await session.end().catch(() => undefined);
  try {
    localStorage.removeItem(returnKey);
  } catch {}
  setState({ kind: "signedOut", notice: null });
  clearCache();
}

function takeReturnPath() {
  try {
    const path = localStorage.getItem(returnKey);
    localStorage.removeItem(returnKey);
    if (path && validReturnPath(path)) return path;
  } catch {}
  return null;
}

export function startSession(replace: (path: string) => void) {
  if (started) return;
  started = true;
  checkSession(replace).catch((error: unknown) =>
    setState({ kind: "error", message: errorText(error) }),
  );
}

/** Returns false when the person did not want the account the link opens. */
async function exchange(code: string, signingUp: boolean) {
  const result = await session.exchange(code, signingUp);
  if (result.signed_in) return true;
  const confirmed = await new Promise<boolean>((answer) =>
    setState({ kind: "confirm", account: result, signingUp, answer }),
  );
  if (confirmed) await session.exchange(code, signingUp, true);
  return confirmed;
}

async function checkSession(replace: (path: string) => void) {
  const signingUp = signupEnabled && isSignupPath(location.pathname);
  const taken = takeCode(location.href);
  let entered = false;
  if (taken !== null) {
    const url = new URL(taken.href);
    // The code stays in the address until the link is answered, so a reload asks again.
    const clean = signingUp ? "/signup" : url.pathname + url.search + url.hash;
    try {
      entered = await exchange(taken.code, signingUp);
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 401 || (signingUp && error.status === 400))
      ) {
        replace(clean);
        setState({ kind: "signedOut", notice: "expired" });
        return;
      }
      throw error;
    }
    replace(entered ? (signingUp ? "/" : (takeReturnPath() ?? clean)) : clean);
  }
  const user = await me();
  if (user && signingUp && !entered) replace("/");
  setState(user ? { kind: "signedIn", user } : { kind: "signedOut", notice: null });
}
