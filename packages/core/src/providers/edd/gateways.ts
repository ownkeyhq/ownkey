const paddleClassic = new Set(["paddle", "paddle_classic", "owp_edd_paddle"]);

export const eddBillingProvider = "paddle_classic";

export function isEddPaddleClassicGateway(gateway: string | null | undefined): boolean {
  return gateway != null && paddleClassic.has(gateway);
}

export function eddGatewayIdentity(gateway: string | null): string | null {
  return isEddPaddleClassicGateway(gateway) ? eddBillingProvider : gateway;
}
