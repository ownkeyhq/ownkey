import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { KeyMode } from "../auth/api-keys";
import type { BrowserAudience } from "../auth/browser-sessions";
import type { MailMessage } from "../emails/service";
import type { HostedPolarConfig } from "../providers/polar/hosted";
import type { DirectUploadSigner } from "../releases/presign";
import type { Scope } from "./registry";

export type Db = DrizzleD1Database<Record<string, never>>;

export interface Auth {
  sellerId: string;
  scope: Scope | "proxy";
  apiKeyId: string;
  customerId?: string;
  customerBrandId?: string;
}

export interface OpContext {
  db: Db;
  d1: D1Database;
  files: R2Bucket;
  auth: Auth;
  secrets: { credentialsKey: string; downloadHmacKey: string };
  apiOrigin: string;
  directUpload?: DirectUploadSigner;
  eddLegacyEnabled?: boolean;
  includeKeyVisibility?: boolean;
  keyMode: KeyMode;
  providerMode?: "sandbox";
  now: () => Date;
  fetch: typeof fetch;
  cache: Cache | null;
  waitUntil: (promise: Promise<unknown>) => void;
  events: Queue<{ eventId: string }> | null;
  clientIp: string | null;
  publicClientIp?: () => Promise<string | null>;
  proxySellerId?: () => Promise<string | null>;
  rateLimit: (bucket: "ip" | "key" | "proxy", key: string) => Promise<boolean>;
  reportLinkFailure?: (error: unknown, stage: "prepare" | "enqueue" | "send") => void;
  mailer: SendEmail | null;
  reserveEmail: (source: "critical" | "notice" | "signup") => Promise<boolean>;
  mailQueue: Queue<MailMessage> | null;
  emailFrom: string | null;
  brandEmailFrom: (sellerId: string, brandId: string) => string | null;
  appOrigin: string;
  hostedPolar?: HostedPolarConfig | undefined;
  hostedCheckoutEnabled?: boolean;
  verifyBuyerSignIn?: (email: string) => Promise<void>;
  signInAudience?: () => Promise<BrowserAudience>;
  vapidPrivateKey?: string | undefined;
  offlineSigningKey?: string | undefined;
}
