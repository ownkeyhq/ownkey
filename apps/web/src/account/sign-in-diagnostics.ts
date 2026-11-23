import { ApiError } from "../shared/errors.ts";

type SignInTransport = "storefront" | "bearer";

function classify(error: unknown) {
  if (!(error instanceof ApiError)) return "network";
  switch (error.code) {
    case "storefront_network":
      return "network";
    case "storefront_timeout":
    case "bridge_timeout":
      return "timeout";
    case "invalid_reply":
    case "storefront_invalid_reply":
      return "invalid_reply";
    default:
      return "http";
  }
}

export async function reportSignInFailure(
  transport: SignInTransport,
  emptyCode: boolean,
  error: unknown,
): Promise<void> {
  const category = classify(error);
  const attempt = error instanceof ApiError ? error.signInAttempt : null;
  const status =
    error instanceof ApiError
      ? (error.observedStatus ??
        (category === "http" && error.status >= 400 && error.status <= 599 ? error.status : null))
      : null;
  await fetch("/app/account/sign-in-diagnostics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    keepalive: true,
    body: JSON.stringify({
      attempt: attempt ?? crypto.randomUUID(),
      transport,
      failure: emptyCode ? "empty_code" : category,
      status,
    }),
  });
}
