import { ApiError } from "../../../../shared/errors.ts";

export function importError(error: unknown) {
  return error instanceof TypeError || (error instanceof ApiError && error.status === 0)
    ? new Error("Ownkey could not be reached. Check your connection, then continue.")
    : error;
}
