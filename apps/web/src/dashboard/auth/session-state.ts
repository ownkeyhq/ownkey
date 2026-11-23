import { takeCode } from "@ownkey/embed";
import { useSyncExternalStore } from "react";
import { readConfig } from "../../shared/config.ts";
import { ApiError, errorText } from "../../shared/errors.ts";
import { type Me, me, session } from "../api.ts";

export const signupEnabled = !import.meta.env.SSR && readConfig().signup_enabled === true;
const returnKey = "ownkey.return";

export type Notice = "expired" | "ended" | null;
type SessionState =
  | { kind: "checking" }
  | { kind: "signedOut"; notice: Notice }
  | { kind: "signedIn"; user: Me }
  | { kind: "error"; message: string };

let state: SessionState = { kind: "checking" };
let started = false;
const listeners = new Set<() => void>();

function setState(next: SessionState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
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

export async function signOut(clearCache: () => void) {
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

async function checkSession(replace: (path: string) => void) {
  const signingUp = signupEnabled && isSignupPath(location.pathname);
  const taken = takeCode(location.href);
  if (taken !== null) {
    if (!signingUp) {
      const url = new URL(taken.href);
      replace(url.pathname + url.search + url.hash);
    }
    try {
      await (signingUp ? session.exchangeSignup(taken.code) : session.exchange(taken.code));
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 401 || (signingUp && error.status === 400))
      ) {
        if (signingUp) replace("/signup");
        setState({ kind: "signedOut", notice: "expired" });
        return;
      }
      throw error;
    }
    const next = signingUp ? "/" : takeReturnPath();
    if (next !== null) replace(next);
  }
  const user = await me();
  if (user && signingUp && taken === null) replace("/");
  setState(user ? { kind: "signedIn", user } : { kind: "signedOut", notice: null });
}
