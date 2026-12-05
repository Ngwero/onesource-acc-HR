import { NextRequest, after } from "next/server";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { isSmtpConfigured, sendOtpEmail } from "@/services/email.service";
import { sendWithTimeout } from "@/lib/smtp-send";

const schema = z.object({
  email: z.string().email(),
});

/** Resend only if a login OTP was already issued and is still within a short window. */
const RESEND_WINDOW_MS = 15 * 60 * 1000;
const RESEND_COOLDOWN_MS = 45 * 1000;

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return errorResponse("Validation failed", parsed.error.issues);
    }

    const email = parsed.data.email.trim();
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: {
        id: true,
        email: true,
        status: true,
        deletedAt: true,
        otpCode: true,
        otpExpiry: true,
      },
    });

    // Same generic message whether user exists or not
    if (!user || user.status !== "ACTIVE" || user.deletedAt) {
      return errorResponse("Unable to resend OTP. Sign in again.", [], 400);
    }

    if (!user.otpCode || !user.otpExpiry) {
      return errorResponse("No pending login OTP. Enter your password again.", [], 400);
    }

    const expiresAt = new Date(user.otpExpiry).getTime();
    const issuedAt = expiresAt - 10 * 60 * 1000;
    if (Date.now() - issuedAt > RESEND_WINDOW_MS) {
      return errorResponse("OTP session expired. Enter your password again.", [], 400);
    }

    // Cooldown: if expiry was just refreshed (within cooldown of a 10-min window), block
    const msLeft = expiresAt - Date.now();
    const maxLeft = 10 * 60 * 1000;
    if (msLeft > maxLeft - RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil((msLeft - (maxLeft - RESEND_COOLDOWN_MS)) / 1000);
      return errorResponse(`Please wait ${waitSec}s before resending.`, [], 429);
    }

    const smtpReady = await isSmtpConfigured();
    if (!smtpReady && process.env.NODE_ENV === "production") {
      return errorResponse(
        "Could not send OTP email. Configure SMTP in Settings or Railway.",
        [],
        503
      );
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpExpiry = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { otpCode: otp, otpExpiry },
    });

    const mailPromise = sendOtpEmail(user.email, otp, "login");
    const mail = await sendWithTimeout(mailPromise, 6_000);

    if (mail.timedOut) {
      after(() => {
        void mailPromise.then((result) => {
          if (!result.sent) {
            console.error("[resend login otp deferred]", result.reason || "send failed");
          }
        });
      });
      return successResponse(
        {
          email: user.email,
          emailDelivered: false,
          previewUrl: null,
          cooldownSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000),
        },
        `New OTP is being sent to ${user.email}. Check inbox/spam shortly.`
      );
    }

    if (!mail.sent) {
      console.error("[resend login otp]", mail.reason || "send failed");
      const isAuthFail = /535|authentication|Invalid login/i.test(mail.reason || "");
      return errorResponse(
        isAuthFail
          ? "OTP email failed: SMTP username/password rejected. Update SMTP_PASS on Railway."
          : `OTP email failed: ${mail.reason || "mail server error"}.`,
        [],
        503
      );
    }

    return successResponse(
      {
        email: user.email,
        emailDelivered: true,
        previewUrl: mail.previewUrl || null,
        cooldownSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000),
      },
      `A new OTP was sent to ${user.email}.`
    );
  } catch (error) {
    console.error("Resend login OTP error:", error);
    const detail = error instanceof Error ? error.message : "Unexpected server error";
    return errorResponse(`Resend failed: ${detail}`, [], 500);
  }
}
