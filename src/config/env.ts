import { z } from "zod";

const boolish = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  MONGODB_DB: z.string().min(1).default("mandalhisab"),
  AUTH_SECRET: z.string().min(16, "AUTH_SECRET must be at least 16 characters"),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  REQUIRE_EMAIL_VERIFICATION: boolish,
  APP_URL: z.string().url().default("http://localhost:4000"),
  FRONTEND_URL: z.string().url().default("http://localhost:3000"),
  CORS_ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  ORG_REGISTRATION_POLICY: z.enum(["open", "approval", "disabled"]).default("approval"),
  CRON_SECRET: z.string().optional(),
  EMAIL_FROM: z.string().default("MandalHisab <no-reply@example.com>"),
  RESEND_API_KEY: z.string().optional(),
  BLOB_READ_WRITE_TOKEN: z.string().optional(),
  /**
   * Firebase service account (the JSON key file, as-is or base64-encoded) used to send phone
   * push notifications through Firebase Cloud Messaging. Unset = no pushes (in-app only).
   */
  FCM_SERVICE_ACCOUNT: z.string().optional(),
  /**
   * Encrypts the nightly server backups (server-backup.service). Any long random text (32+
   * characters); keep a copy somewhere safe — without it the backups can't be restored.
   * Unset = no nightly server backups.
   */
  BACKUP_ENCRYPTION_KEY: z.string().min(32, "BACKUP_ENCRYPTION_KEY must be at least 32 characters").optional(),
  /**
   * Sign in with Google: our OAuth client IDs (comma-separated) an ID token may be made for — the
   * Web client ID (website + Android app) and the iOS client ID. Unset = no Google sign-in.
   */
  GOOGLE_CLIENT_IDS: z.string().optional(),
  /**
   * Sign in with Apple: the iOS bundle ID (com.mandalhisab.app, the iPhone app) and the Services
   * ID (the website), comma-separated. Unset = no Apple sign-in.
   */
  APPLE_CLIENT_IDS: z.string().optional(),
  /**
   * The Sign in with Apple key (Apple Developer → Keys): team ID, key ID and the .p8 file's text.
   * Used to revoke the person's Apple sign-in when they delete their account. Unset = no revoke.
   */
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_PRIVATE_KEY: z.string().optional(),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  /**
   * Personal Hisab bill scanning: an Anthropic API key, used to read the total, date and shop off
   * a bill photo / PDF. Unset = bills are still kept with entries, but nothing is filled in.
   */
  ANTHROPIC_API_KEY: z.string().optional(),
  BILL_READER_MODEL: z.string().default("claude-haiku-5-5"),
  /** How many bills one person can scan in a calendar month (India time). */
  PERSONAL_BILLS_PER_MONTH: z.coerce.number().int().min(0).max(1000).default(10),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

/** Lazily validated server environment. Never import this from client code. */
export function env(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid server environment: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Test helper: forget the cached env so tests can change process.env. */
export function resetEnvCache() {
  cached = null;
}
