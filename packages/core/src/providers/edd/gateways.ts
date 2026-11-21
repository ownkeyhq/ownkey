const paddleClassic = new Set(["paddle", "paddle_classic", "owp_edd_paddle"]);

export function isEddPaddleClassicGateway(gateway: string | null | undefined): boolean {
  return gateway != null && paddleClassic.has(gateway);
}

export function eddGatewayIdentity(gateway: string | null): string | null {
  return isEddPaddleClassicGateway(gateway) ? "paddle_classic" : gateway;
}
