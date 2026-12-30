# Email

Ownkey uses Cloudflare Email Service via `send_email`. See [sender configuration and delivery
event subscriptions](../packages/core/src/emails/README.md) to set it up. Purchase emails use
the brand's [purchase delivery](customer-account.md#purchase-delivery) and
[buyer instructions](customer-account.md#buyer-instructions).

## Delivery

* Purchase and sign-in templates are `license_issued` and `login_link`.
* Buyer and seller sign-in links are sent directly, after the HTTP response, so the wait for the email
  queue does not delay them and the response reveals nothing about the address
  ([rule-17](../SPEC.md#rule-17)). Before the direct send, Ownkey puts a copy on the email queue with a
  20-second delay. The queue skips the copy when the link is already sent. When the direct send failed,
  took longer than 10 seconds or stopped with the Worker, the queue sends the same link with its usual
  retries. A send that timed out or stopped may still have gone out, so a buyer or seller can rarely get
  the same link twice. If the queue does not take the copy within 3 seconds, the direct send goes ahead
  without it.
* Every other email goes out through the queue. The queue consumer gives up on one email after 60
  seconds and on one push request after 10 seconds and retries it later, so a send that hangs holds up
  the messages behind it for a limited time. An email that timed out may still have gone out, so any
  email can rarely arrive more than once.
* `sent` means Cloudflare accepted the email. Cloudflare's delivery events then say what the recipient's server did, through a queue separate from the email queue. For each Cloudflare message Ownkey keeps the latest delivery state, the time the recipient's server first accepted it, and why it was last deferred or not delivered. A deferred event never replaces a final state, whatever the order the events arrive in. Among final states the latest wins, because a server can accept an email and bounce it a moment later. An email sent more than once shows its last message. Failing to record a delivery never delays or repeats a send. The event's recipient, sender and subject are not stored, and addresses are removed from the stored reason. `emails.list` returns `delivery_status`, `delivered_at` and `delivery_error`, and the customer card shows them.

## Shared sending budget

Every attempt to send through Cloudflare needs a fresh reservation, including a retry after an
error or timeout. An uncertain result still costs a slot. SQLite Durable Objects track reservation
times by source for a rolling 24 hours. They receive no addresses or message IDs.

* Of 2,000 sends, 1,900 are shared. Fantasma can use up to 400 and Oner up to 100. Ownkey's sign-in
  and purchase emails can use any remaining shared slot. Operator alerts have a separate 50 slots;
  the last 50 cover sends outside the counter, including during rollout.
* Ownkey stops notices and seller signup at 350 combined or 1,400 total Ownkey reservations.
  Notices wait after 300 per day or 50 shared reservations in ten minutes. Signup has its own
  limit of 30 in ten minutes and 100 in 24 hours.
* If the counter refuses a reservation or does not answer within two seconds, Ownkey does not send.
  Sign-in links keep their short retries. Signup retries span the ten-minute burst window and fit
  inside the 15-minute link lifetime. The consumer republishes other mail before acknowledging the
  original, with a one-minute delay for the first purchase retry and 15 minutes otherwise. Each
  delivery checks eligibility again.

Other production Workers bind to the `EmailBudget` entrypoint of `ownkey-production` via a private
service binding. Call `reserve(source: "fantasma" | "oner"): Promise<boolean>` once immediately
before each attempt. Only `true` grants a slot. `false` means capacity ran out; an invalid source or
unavailable service throws. There is no HTTP route. Keep the `EmailQuota` namespace and the `account`
and `operators` object names across deploys and rollbacks to preserve both windows.

## Daily limit

* Besides the shared budget, license and renewal emails count toward a limit per seller and UTC day: 50 in a trial, and on a hosted
  plan the plan's license count, at least 1,000. Once the trial is over, a seller whose latest hosted subscription was paid
  for and ended keeps 1,000, one that never paid keeps 50. Operator-managed sellers have no limit.
* An email over the limit waits in the queue for the next UTC day with the error `daily email limit
  reached`. One that is still over the limit when it is more than three days old becomes `failed`. The
  seller can resend a license email, and the buyer still finds the key in the account and on the
  purchase page. A renewal email is not sent again: a reminder whose date passes while it waits is
  dropped, and the next step follows on its own date.
* Sign-in links and Ownkey's emails to the seller do not count toward it. The sign-in links a seller
  sends with `emails.sendSignInLink` have the same limit of their own and are refused with
  `rate_limited` above it. Links that buyers request themselves do not count there.

## Renewal reminders

* The 03:00 UTC cron queues renewal notices for renewable licenses at UTC calendar offsets from `paid_until`: `renew_reminder_30`, `renew_reminder_7`, and `renew_reminder_1` before the end, then `license_expired` the day after and `license_expired_30` thirty days after. A missed step remains eligible for three days after its scheduled date, while the license is on the applicable side of expiry. Each step is sent once per license period. An existing `renew_reminder` counts as the 30-day step.
* When a tracked subscription becomes canceled or set to cancel at period end with 0 to 29 UTC calendar
  days left, Ownkey queues `subscription_canceled` as part of applying the provider snapshot. The
  remaining sequence skips steps scheduled before the cancellation. One notice per license can go out on
  a UTC day.
* All six notices link to the license in the branded account and include a signed one-click link that
  stops reminders for that license. The link submits a signed POST after a user-activated browser
  navigation. Browsers without a user-activation signal show a confirmation button. The notices show any
  end date for updates and the separate support date. Delivery checks the current period, renewal
  eligibility and opt-out again. A renewal drops messages queued for the old period. A disabled license,
  a subscription that will charge again, or an opt-out stops the sequence.

* Renewal reminders for active subscriptions and failed-payment emails are the provider's job, not
  Ownkey's.

The stale-email sweep republishes rows whose initial queue publication failed. During a
[Lemon Squeezy subscription migration](provider-reference.md#lemon-squeezy-to-polar), a
cancellation notice waits at least 24 hours and rechecks the license's subscriptions before
it can send.

## Seller notifications

Every seller user gets a notification for a new sale (a new or upgrade payment), a renewal, a refund or chargeback, and a subscription that becomes canceled or past due. The notification is written in the same batch as the provider event's payment, refund or subscription write, keyed per user, so a replayed event adds nothing; an imported payment adds none. The dashboard lists them newest first with an unread count (`notifications.list`, `notifications.markRead`).

Push is web push to the 20 devices the user registered last: a desktop browser, or an iPhone or iPad with the dashboard added
to the Home Screen (iOS 16.4 and later). `/settings/notifications` turns push on for this device and
turns each event on or off; a turned-off event stays in the list. Pushes leave from the email queue
after the provider event is applied, so a push service failure never holds the event back. A push
service answer of 404 or 410 removes the device; 429 and 5xx retry that device alone. Payloads are
encrypted per RFC 8291 and signed with VAPID (RFC 8292) on WebCrypto; the key is the `VAPID_PRIVATE_KEY`
Worker secret, which [`scripts/provision.sh secrets`](../scripts/provision.sh) creates when missing.
These operations belong to the signed-in user, so they live in the dashboard registry only: an API key
has no user.

Ownkey holds a Lemon Squeezy cancellation push for 24 hours from the provider update. At delivery it
checks the original subscription and any others on the license using the same billing rules as the
buyer's cancellation email. It skips the push if a subscription still bills, can resume, or is retrying
payment, or if a newer cancellation supersedes the event. The dashboard keeps the notification for the
provider event.
