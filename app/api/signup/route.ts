import { NextRequest } from "next/server";
import { Pool } from "pg";

import { handleSignup } from "@/lib/signup-handler";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export async function POST(request: NextRequest) {
  return handleSignup(request, pool);
}
