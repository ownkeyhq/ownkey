export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly signInAttempt: string | null;
  readonly observedStatus: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    observation?: { attempt: string | null; status: number | null },
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.signInAttempt = observation?.attempt ?? null;
    this.observedStatus = observation?.status ?? null;
  }
}

export async function parseResponse(res: Response): Promise<unknown> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  if (res.ok) return body;
  const envelope = body as {
    error?: { code?: unknown; message?: unknown };
    sign_in_attempt?: unknown;
    observed_status?: unknown;
  } | null;
  const error = envelope?.error ?? {};
  const attempt = res.headers.get("X-Ownkey-Sign-In-Attempt") ?? envelope?.sign_in_attempt;
  const status = envelope?.observed_status;
  throw new ApiError(
    res.status,
    typeof error.code === "string" ? error.code : "http_error",
    typeof error.message === "string" ? error.message : "",
    {
      attempt:
        typeof attempt === "string" &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt)
          ? attempt
          : null,
      status:
        typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
          ? status
          : null,
    },
  );
}

export function errorText(error: unknown, fallback = "Something went wrong. Try again."): string {
  if (error instanceof ApiError && error.status < 500 && error.message !== "") {
    return error.message;
  }
  return fallback;
}
