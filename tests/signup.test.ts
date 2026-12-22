import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { validateOrigin } from "../lib/csrf";
import {
  normalizeClientIp,
  rateLimitByIP,
  rateLimitStoreSize,
  resetRateLimitStore,
} from "../lib/rate-limit";
import { ALLOWED_ORIGINS, handleSignup, MAX_BODY_BYTES } from "../lib/signup-handler";

type StoredSignup = {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  county: string | null;
};

function createStatefulSignupDb(initialRows: StoredSignup[] = []) {
  const rows: StoredSignup[] = initialRows.map((row) => ({ ...row }));
  const queries: Array<{ text: string; params: unknown[] }> = [];
  let nextId = 100;

  async function query(text: string, params: unknown[] = []) {
    queries.push({ text, params });
    if (!/INSERT INTO signups/i.test(text)) {
      throw new Error(`Unexpected SQL: ${text}`);
    }

    const [first, last, email, phone, county] = params as [
      string,
      string,
      string,
      string | null,
      string | null,
    ];

    const hasLowerNotExists = /WHERE NOT EXISTS\s*\(\s*SELECT 1 FROM signups WHERE LOWER\(email\)\s*=\s*LOWER\(\$3::text\)\s*\)/i.test(
      text
    );
    if (
      hasLowerNotExists &&
      rows.some((r) => r.email.toLowerCase() === email.toLowerCase())
    ) {
      return { rows: [] };
    }

    const existing = rows.find((r) => r.email === email);
    if (!existing) {
      const created: StoredSignup = {
        id: nextId++,
        first_name: first,
        last_name: last,
        email,
        phone,
        county,
      };
      rows.push(created);
      return /RETURNING id/i.test(text) ? { rows: [{ id: created.id }] } : { rows: [] };
    }

    if (/DO UPDATE/i.test(text)) {
      existing.first_name = first;
      existing.last_name = last;
      existing.phone = phone ?? existing.phone;
      existing.county = county ?? existing.county;
      return /RETURNING id/i.test(text) ? { rows: [{ id: existing.id }] } : { rows: [] };
    }

    if (/ON CONFLICT\s*\(email\)\s*DO NOTHING/i.test(text)) {
      return { rows: [] };
    }

    throw new Error(`Unhandled conflict behavior in SQL: ${text}`);
  }

  return { query, rows, queries };
}

function makeRequest(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {}
) {
  return new Request("https://texasrepublicansunited.com/api/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://texasrepublicansunited.com",
      "x-real-ip": "198.51.100.1",
      ...headers,
    },
    body,
    // @ts-expect-error duplex is required for streaming bodies in undici/node fetch
    duplex: typeof body === "string" ? undefined : "half",
  });
}

beforeEach(() => {
  resetRateLimitStore();
});

describe("tru CSRF origin validation", () => {
  it("fails closed when Origin is missing or cross-origin", () => {
    const missing = new Request("https://texasrepublicansunited.com/api/signup", {
      method: "POST",
    });
    assert.equal(validateOrigin(missing, ALLOWED_ORIGINS), false);

    const cross = new Request("https://texasrepublicansunited.com/api/signup", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(validateOrigin(cross, ALLOWED_ORIGINS), false);

    const allowed = new Request("https://texasrepublicansunited.com/api/signup", {
      method: "POST",
      headers: { origin: "https://texasrepublicansunited.com" },
    });
    assert.equal(validateOrigin(allowed, ALLOWED_ORIGINS), true);
  });

  it("returns 403 from handleSignup when Origin is missing", async () => {
    const db = createStatefulSignupDb();
    const req = new Request("https://texasrepublicansunited.com/api/signup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": "198.51.100.2",
      },
      body: JSON.stringify({
        firstName: "Sam",
        lastName: "Houston",
        email: "sam@houston.test",
      }),
    });

    const res = await handleSignup(req, db);
    assert.equal(res.status, 403);
    assert.equal(db.rows.length, 0);

    const crossRes = await handleSignup(
      makeRequest(
        JSON.stringify({
          firstName: "Sam",
          lastName: "Houston",
          email: "sam@houston.test",
        }),
        { origin: "https://evil.example", "x-real-ip": "198.51.100.3" }
      ),
      db
    );
    assert.equal(crossRes.status, 403);
    assert.equal(db.rows.length, 0);
  });

  it("enforces IP rate limit through handleSignup under rotating X-Forwarded-For", async () => {
    const db = createStatefulSignupDb();
    for (let i = 0; i < 5; i++) {
      const res = await handleSignup(
        makeRequest(
          JSON.stringify({
            firstName: "Sam",
            lastName: "Houston",
            email: `sam${i}@houston.test`,
          }),
          { "x-real-ip": "198.51.100.99", "x-forwarded-for": `10.0.0.${i + 1}` }
        ),
        db
      );
      assert.equal(res.status, 200);
    }

    const blocked = await handleSignup(
      makeRequest(
        JSON.stringify({
          firstName: "Sam",
          lastName: "Houston",
          email: "sam6@houston.test",
        }),
        { "x-real-ip": "198.51.100.99", "x-forwarded-for": "10.0.0.99" }
      ),
      db
    );
    assert.equal(blocked.status, 429);
  });
});

describe("tru signup PII protection and response shape", () => {
  it("normalizes email to lowercase, preserves existing PII on duplicate, and omits id", async () => {
    const db = createStatefulSignupDb();

    const first = await handleSignup(
      makeRequest(
        JSON.stringify({
          firstName: "Sam",
          lastName: "Houston",
          email: "Sam@Houston.Test",
          phone: "512-555-0142",
          county: "Travis",
          interests: [],
        })
      ),
      db
    );
    assert.equal(first.status, 200);
    const firstJson = (await first.json()) as Record<string, unknown>;
    assert.deepEqual(firstJson, { success: true });
    assert.equal("id" in firstJson, false);

    const duplicate = await handleSignup(
      makeRequest(
        JSON.stringify({
          firstName: "Attacker",
          lastName: "Overwrite",
          email: "sam@houston.test",
          phone: "999-555-9999",
          county: "Bexar",
        }),
        { "x-real-ip": "198.51.100.3" }
      ),
      db
    );
    assert.equal(duplicate.status, 200);
    const dupJson = (await duplicate.json()) as Record<string, unknown>;
    assert.deepEqual(dupJson, { success: true });
    assert.equal("id" in dupJson, false);

    assert.equal(db.rows.length, 1);
    assert.deepEqual(db.rows[0], {
      id: 100,
      first_name: "Sam",
      last_name: "Houston",
      email: "sam@houston.test",
      phone: "512-555-0142",
      county: "Travis",
    });
  });

  it("does not duplicate or overwrite a pre-existing legacy mixed-case row", async () => {
    const legacyRow: StoredSignup = {
      id: 42,
      first_name: "Sam",
      last_name: "Houston",
      email: "Sam@Houston.test",
      phone: "512-555-0142",
      county: "Travis",
    };
    const db = createStatefulSignupDb([legacyRow]);

    const res = await handleSignup(
      makeRequest(
        JSON.stringify({
          firstName: "Imposter",
          lastName: "Overwrite",
          email: "sam@houston.test",
          phone: "000-000-0000",
          county: "Dallas",
        })
      ),
      db
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });
    assert.equal(db.rows.length, 1);
    assert.deepEqual(db.rows[0], legacyRow);
  });
});

describe("tru signup body limit and field validation", () => {
  it("returns 413 for payloads exceeding 16 KB (Content-Length and streamed)", async () => {
    const db = createStatefulSignupDb();
    const oversized = JSON.stringify({
      firstName: "Sam",
      lastName: "Houston",
      email: "sam@houston.test",
      county: "A".repeat(MAX_BODY_BYTES + 100),
    });

    const headerRes = await handleSignup(
      makeRequest(oversized, {
        "content-length": String(Buffer.byteLength(oversized)),
        "x-real-ip": "198.51.100.10",
      }),
      db
    );
    assert.equal(headerRes.status, 413);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(oversized);
        controller.enqueue(bytes.subarray(0, 8192));
        controller.enqueue(bytes.subarray(8192));
        controller.close();
      },
    });
    const streamRes = await handleSignup(
      makeRequest(stream, { "x-real-ip": "198.51.100.11" }),
      db
    );
    assert.equal(streamRes.status, 413);
    assert.equal(db.rows.length, 0);
  });

  it("returns 400 for malformed JSON, non-string fields, invalid emails, control/template chars, and overlong fields", async () => {
    const db = createStatefulSignupDb();
    const badPayloads: string[] = [
      "{not-json",
      "[]",
      JSON.stringify({ firstName: 123, lastName: "Houston", email: "sam@houston.test" }),
      JSON.stringify({ firstName: "Sam", lastName: {}, email: "sam@houston.test" }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: ["sam@houston.test"] }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "sam@houston.test", phone: 5125550100 }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "sam@houston.test", county: { name: "Travis" } }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "not-an-email" }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "sam@houston.test." }),
      JSON.stringify({ firstName: "Sam\nEvil", lastName: "Houston", email: "sam@houston.test" }),
      JSON.stringify({ firstName: "Sam {{x}}", lastName: "Houston", email: "sam@houston.test" }),
      JSON.stringify({ firstName: "A".repeat(101), lastName: "Houston", email: "sam@houston.test" }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "sam@houston.test", phone: "1".repeat(41) }),
      JSON.stringify({ firstName: "Sam", lastName: "Houston", email: "sam@houston.test", county: "C".repeat(101) }),
    ];

    for (let i = 0; i < badPayloads.length; i++) {
      const res = await handleSignup(
        makeRequest(badPayloads[i]!, { "x-real-ip": `198.51.100.${20 + i}` }),
        db
      );
      assert.equal(res.status, 400, `expected 400 for payload #${i}: ${badPayloads[i]}`);
    }
    assert.equal(db.rows.length, 0);
  });
});

describe("tru rateLimitByIP hardening", () => {
  it("keys strictly off x-real-ip, collapses IPv6 /64, and ignores rotating X-Forwarded-For", () => {
    const send = (realIp: string, xff: string) =>
      rateLimitByIP(
        new Request("https://texasrepublicansunited.com/api/signup", {
          method: "POST",
          headers: { "x-real-ip": realIp, "x-forwarded-for": xff },
        }),
        "signup",
        2,
        60_000
      );

    assert.equal(send("2001:db8:abcd:0012::1", "10.0.0.1").success, true);
    assert.equal(send("2001:0db8:ABCD:12:aaaa:bbbb:cccc:dddd", "10.0.0.2").success, true);
    assert.equal(send("2001:db8:abcd:12::9999", "10.0.0.3").success, false);
    assert.equal(send("2001:db8:abcd:0013::1", "10.0.0.4").success, true);

    assert.equal(normalizeClientIp("::ffff:198.51.100.7"), "198.51.100.7");
    const once = normalizeClientIp("2001:DB8:1:2:3:4:5:6");
    assert.equal(once, "2001:0db8:0001:0002::/64");
    assert.equal(normalizeClientIp(once), once);
  });

  it("caps store size at maxEntries and fails closed without evicting active lockouts", () => {
    const hit = (ip: string) =>
      rateLimitByIP(
        new Request("https://texasrepublicansunited.com/api/signup", {
          method: "POST",
          headers: { "x-real-ip": ip },
        }),
        "signup",
        1,
        60_000,
        3
      );

    assert.equal(hit("198.51.100.1").success, true);
    assert.equal(hit("198.51.100.1").success, false);
    assert.equal(hit("198.51.100.2").success, true);
    assert.equal(hit("198.51.100.3").success, true);

    for (let i = 4; i <= 15; i++) {
      assert.equal(hit(`198.51.100.${i}`).success, false);
    }
    assert.equal(rateLimitStoreSize(), 3);
    assert.equal(hit("198.51.100.1").success, false);
  });
});
