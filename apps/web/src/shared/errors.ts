export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function parseResponse(res: Response): Promise<unknown> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  if (res.ok) return body;
  const error =
    typeof body === "object" && body !== null && "error" in body
      ? (body.error as { code?: unknown; message?: unknown })
      : {};
  throw new ApiError(
    res.status,
    typeof error.code === "string" ? error.code : "http_error",
    typeof error.message === "string" ? error.message : "",
  );
}

export function errorText(error: unknown, fallback = "Something went wrong. Try again."): string {
  if (error instanceof ApiError && error.status < 500 && error.message !== "") {
    return error.message;
  }
  return fallback;
}
