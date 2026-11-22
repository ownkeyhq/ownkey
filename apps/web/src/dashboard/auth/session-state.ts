import { takeCode } from "@ownkey/embed";
import { useSyncExternalStore } from "react";
import { readConfig } from "../../shared/config.ts";
import { ApiError, errorText } from "../../shared/errors.ts";
import { type Me, me, session } from "../api.ts";

export const signupEnabled = readConfig().signup_enabled === true;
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
  return path === "/signup" || path === "/signup/confirm";
}

export function endExpiredSession() {
  if (state.kind !== "signedIn") return false;
  try {
    localStorage.setItem(returnKey, location.pathname + location.search);
  } catch {}
  setState({ kind: "signedOut", notice: "ended" });
  return true;
}

export async function signOut(clearCache: () => void) {
  await session.end().catch(() => undefined);
  setState({ kind: "signedOut", notice: null });
  clearCache();
}

function takeReturnPath() {
  try {
    const path = localStorage.getItem(returnKey);
    localStorage.removeItem(returnKey);
    if (
      path &&
      /^\/(?![/\\])/.test(path) &&
      new URL(path, location.origin).origin === location.origin
    )
      return path;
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
