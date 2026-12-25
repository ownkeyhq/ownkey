export const paymentProviders = [
  "lemonsqueezy",
  "polar",
  "paddle_classic",
  "paddle_billing",
  "stripe",
  "edd",
] as const;

export const paymentTypes = ["new", "renewal", "upgrade", "refunded"] as const;
