export const browserSessionPath = "/ownkey/session";

const operations = [
  "browserSession.exchange",
  "browserSession.status",
  "browserSession.logout",
  "account.get",
  "account.receiptLink",
  "account.deactivateSite",
  "account.deactivateDevice",
  "account.releases",
  "account.downloadLink",
  "account.manageSubscription",
  "account.renew",
  "purchase.recover",
] as const;

export type BrowserOperation = (typeof operations)[number];

export type BrowserRequest = {
  operation: BrowserOperation;
  input: object;
};

export function readBrowserRequest(data: Record<string, unknown>): BrowserRequest | null {
  const { operation, input } = data;
  if (
    Object.keys(data).length !== 3 ||
    !operations.some((name) => name === operation) ||
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    return null;
  }
  return { operation: operation as BrowserOperation, input };
}
