import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { ApiError } from '../http/errors.js';

export async function sendOtpEmail(params: {
  to: string;
  code: string;
  purpose: 'SIGNUP' | 'RECOVERY';
}): Promise<{ sent: boolean; provider: string }> {
  const to = params.to.trim().toLowerCase();

  if (env.SANDBOX_MODE) {
    logger.info({ toMask: to.replace(/(.).+(@.+)/, '$1***$2'), purpose: params.purpose }, 'Sandbox email OTP skipped');
    return { sent: true, provider: 'SANDBOX_EMAIL' };
  }

  if (!env.BREVO_API_KEY || !env.EMAIL_FROM) {
    throw new ApiError(
      503,
      'EMAIL_NOT_CONFIGURED',
      'Email OTP is not configured yet. Set BREVO_API_KEY and EMAIL_FROM in environment variables.'
    );
  }

  const appName = process.env.NEXT_PUBLIC_APP_NAME || 'Veltro';
  const subject =
    params.purpose === 'SIGNUP'
      ? `${params.code} is your ${appName} verification code`
      : `${params.code} is your ${appName} password reset code`;
  const heading =
    params.purpose === 'SIGNUP' ? 'Verify your email address' : 'Reset your password';
  const bodyNote =
    params.purpose === 'SIGNUP'
      ? `Use the 6-digit code below to complete your ${appName} registration. It expires in 10 minutes.`
      : `Use the 6-digit code below to reset your ${appName} password. It expires in 10 minutes. If you did not request this, ignore this email.`;

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: appName, email: env.EMAIL_FROM },
      to: [{ email: to }],
      subject,
      textContent: `${heading}\n\nYour code: ${params.code}\n\n${bodyNote}`,
      htmlContent: `
        <div style="font-family:Arial,sans-serif;background:#000000;color:#EAECEF;padding:28px;border-radius:12px;max-width:480px;margin:0 auto;">
          <div style="font-size:18px;font-weight:700;color:#0ECB81;margin-bottom:12px;">${appName}</div>
          <h2 style="margin:0 0 12px;font-size:20px;color:#FFFFFF;">${heading}</h2>
          <p style="margin:0 0 20px;font-size:14px;color:#9AA4B2;line-height:1.5;">${bodyNote}</p>
          <div style="background:#0B0E11;border:1px solid #1E2329;border-radius:10px;padding:16px;text-align:center;font-family:monospace;font-size:28px;font-weight:700;letter-spacing:8px;color:#0ECB81;">
            ${params.code}
          </div>
          <p style="margin:20px 0 0;font-size:12px;color:#5E6673;">Never share this code with anyone.</p>
        </div>
      `,
    }),
    signal: AbortSignal.timeout(12_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    logger.error({ status: res.status, errText: errText.slice(0, 240) }, 'Brevo email OTP send failed');
    throw new ApiError(502, 'EMAIL_SEND_FAILED', 'Could not send verification email. Check Brevo sender & API key.');
  }

  return { sent: true, provider: 'BREVO' };
}
