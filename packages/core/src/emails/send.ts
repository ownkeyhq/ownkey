import { withTimeLimit } from "../time-limit";

// Ten messages that all hang still fit the 15 minutes a queue consumer may run.
const queueSendLimitMs = 60_000;

/** Gives up on a send that hangs. The message may still go out, so a retry can duplicate it. */
export function sendMail(
  mailer: SendEmail,
  message: Parameters<SendEmail["send"]>[0],
  limitMs = queueSendLimitMs,
): Promise<EmailSendResult> {
  return withTimeLimit(mailer.send(message), limitMs, "email send timed out");
}
