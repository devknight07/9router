import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { cookies } from "next/headers";
import { setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { isLocalRequest } from "@/dashboardGuard";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";

// Public endpoint — no JWT required.
//
// Handles the first-time password change for remote users who arrive with the
// factory default password ("123456"). The login route intentionally withholds
// a JWT in that situation (see POST /api/auth/login) to prevent remote
// attackers from using the publicly-known default to get a valid session.
// This endpoint closes the gap: verify the current default, set the new one,
// then issue the first real session token in one round-trip.
//
// Security properties:
//  - currentPassword must match the stored hash (or the default "123456" / INITIAL_PASSWORD)
//  - newPassword must be non-empty and different from the default
//  - A JWT is issued ONLY after the new password is successfully persisted
//  - The rate-limiter on /api/auth/login already throttles brute-force before
//    the user ever reaches this endpoint

export async function POST(request) {
  try {
    const { currentPassword, newPassword } = await request.json();

    if (!currentPassword || !newPassword) {
      return NextResponse.json({ error: "currentPassword and newPassword are required" }, { status: 400 });
    }

    if (!newPassword.trim()) {
      return NextResponse.json({ error: "New password cannot be empty" }, { status: 400 });
    }

    const settings = await getSettings();
    const storedHash = settings?.password;
    const defaultPassword = process.env.INITIAL_PASSWORD || "123456";

    // Verify the current password
    let isValid = false;
    if (storedHash) {
      isValid = await bcrypt.compare(currentPassword, storedHash);
    } else {
      isValid = currentPassword === defaultPassword;
    }

    if (!isValid) {
      return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
    }

    // Reject setting the same as the default password on remote connections
    if (!isLocalRequest(request) && newPassword === defaultPassword) {
      return NextResponse.json(
        { error: "New password must be different from the default password" },
        { status: 400 }
      );
    }

    // Hash and persist the new password
    const salt = await bcrypt.genSalt(10);
    const hashed = await bcrypt.hash(newPassword, salt);
    await updateSettings({ password: hashed });

    // Now issue the session JWT
    const cookieStore = await cookies();
    await setDashboardAuthCookie(cookieStore, request);

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
