import { validateOrigin } from "./csrf";
import { rateLimitByIP } from "./rate-limit";

export const ALLOWED_ORIGINS = [
  "https://texasrepublicansunited.com",
  "https://www.texasrepublicansunited.com",
];

export const MAX_BODY_BYTES = 16 * 1024;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_PHONE_LENGTH = 40;
const MAX_COUNTY_LENGTH = 100;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export const INSERT_SIGNUP_SQL = `INSERT INTO signups (first_name, last_name, email, phone, county, created_at)
       SELECT $1, $2, $3, $4, $5, NOW()
       WHERE NOT EXISTS (
         SELECT 1 FROM signups WHERE LOWER(email) = LOWER($3::text)
       )
       ON CONFLICT (email) DO NOTHING`;

export interface SignupQueryRunner {
  query(text: string, params?: unknown[]): Promise<unknown>;
}

function hasInvalidChars(value: string): boolean {
  return (
    CONTROL_CHARS_RE.test(value) ||
    value.includes("{{") ||
    value.includes("{%")
  );
}

function isValidEmail(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_EMAIL_LENGTH ||
    hasInvalidChars(value) ||
    !EMAIL_RE.test(value)
  ) {
    return false;
  }
  const domain = value.slice(value.indexOf("@") + 1);
  return !domain.startsWith(".") && !domain.endsWith(".") && !domain.includes("..");
}

async function readBoundedJson(
  request: Request,
  maxBytes: number
): Promise<{ data: Record<string, unknown> } | { error: string; status: 400 | 413 }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { error: "Payload too large", status: 413 };
    }
  }

  let rawText: string;
  try {
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel();
            return { error: "Payload too large", status: 413 };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }

      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(merged);
    } else {
      rawText = await request.text();
      if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
        return { error: "Payload too large", status: 413 };
      }
    }
  } catch {
    return { error: "Invalid request body", status: 400 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { error: "Invalid JSON", status: 400 };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "Invalid request body", status: 400 };
  }

  return { data: parsed as Record<string, unknown> };
}

function validateRequiredString(
  field: string,
  value: unknown,
  maxLength: number
): { value: string } | { error: string } {
  if (typeof value !== "string") {
    return { error: `${field} must be a string` };
  }
  if (hasInvalidChars(value)) {
    return { error: `${field} contains invalid characters` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { error: "First name, last name, and email are required" };
  }
  if (trimmed.length > maxLength) {
    return { error: `${field} must be ${maxLength} characters or fewer` };
  }
  return { value: trimmed };
}

function validateOptionalString(
  field: string,
  value: unknown,
  maxLength: number
): { value: string | null } | { error: string } {
  if (value === undefined || value === null) {
    return { value: null };
  }
  if (typeof value !== "string") {
    return { error: `${field} must be a string` };
  }
  if (hasInvalidChars(value)) {
    return { error: `${field} contains invalid characters` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { value: null };
  }
  if (trimmed.length > maxLength) {
    return { error: `${field} must be ${maxLength} characters or fewer` };
  }
  return { value: trimmed };
}

export async function handleSignup(
  request: Request,
  db: SignupQueryRunner
): Promise<Response> {
  if (!validateOrigin(request, ALLOWED_ORIGINS)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { success: rlOk } = rateLimitByIP(request, "signup", 5, 60_000);
  if (!rlOk) {
    return Response.json(
      { error: "Too many attempts. Try again later." },
      { status: 429 }
    );
  }

  const parsed = await readBoundedJson(request, MAX_BODY_BYTES);
  if ("error" in parsed) {
    return Response.json({ error: parsed.error }, { status: parsed.status });
  }

  const { firstName, lastName, email, phone, county } = parsed.data;

  const validatedFirst = validateRequiredString("firstName", firstName, MAX_NAME_LENGTH);
  if ("error" in validatedFirst) {
    return Response.json({ error: validatedFirst.error }, { status: 400 });
  }

  const validatedLast = validateRequiredString("lastName", lastName, MAX_NAME_LENGTH);
  if ("error" in validatedLast) {
    return Response.json({ error: validatedLast.error }, { status: 400 });
  }

  const validatedEmail = validateRequiredString("email", email, MAX_EMAIL_LENGTH);
  if ("error" in validatedEmail) {
    return Response.json({ error: validatedEmail.error }, { status: 400 });
  }
  const normalizedEmail = validatedEmail.value.toLowerCase();
  if (!isValidEmail(normalizedEmail)) {
    return Response.json({ error: "Invalid email format" }, { status: 400 });
  }

  const validatedPhone = validateOptionalString("phone", phone, MAX_PHONE_LENGTH);
  if ("error" in validatedPhone) {
    return Response.json({ error: validatedPhone.error }, { status: 400 });
  }

  const validatedCounty = validateOptionalString("county", county, MAX_COUNTY_LENGTH);
  if ("error" in validatedCounty) {
    return Response.json({ error: validatedCounty.error }, { status: 400 });
  }

  try {
    await db.query(INSERT_SIGNUP_SQL, [
      validatedFirst.value,
      validatedLast.value,
      normalizedEmail,
      validatedPhone.value,
      validatedCounty.value,
    ]);

    return Response.json({ success: true });
  } catch (error) {
    console.error("Signup error:", error);
    return Response.json(
      { error: "Failed to process signup" },
      { status: 500 }
    );
  }
}
