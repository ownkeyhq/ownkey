import { log } from "../log";
import { withTimeLimit } from "../time-limit";

// Ten messages that all hang still fit the 15 minutes a queue consumer may run.
const queueSendLimitMs = 60_000;

/** A null result means we never tried the provider. Never refund a possibly accepted send. */
export async function sendMail(
  mailer: SendEmail,
  reservation: Promise<boolean>,
  message: Parameters<SendEmail["send"]>[0],
  limitMs = queueSendLimitMs,
): Promise<EmailSendResult | null> {
  try {
    if (!(await withTimeLimit(reservation, 2_000, "email reservation timed out"))) return null;
  } catch {
    log("error", "email_budget_unavailable");
    return null;
  }
  return withTimeLimit(mailer.send(message), limitMs, "email send timed out");
}
