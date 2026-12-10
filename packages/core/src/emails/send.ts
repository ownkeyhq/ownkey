import { withTimeLimit } from "../time-limit";

const sendLimitMs = 10_000;

/** Gives up on a send that hangs. The message may still go out, so a retry can duplicate it. */
export function sendMail(
  mailer: SendEmail,
  message: Parameters<SendEmail["send"]>[0],
): Promise<unknown> {
  return withTimeLimit(mailer.send(message), sendLimitMs, "email send timed out");
}
