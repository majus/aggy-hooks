/** Sends the sign-in code through Cloudflare Email Service. Failures are logged, never shown to the caller. */
export async function sendOtpEmail(env, cfg, to, code) {
  if (!env.EMAIL) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'email_binding_missing' }));
    return false;
  }
  try {
    await env.EMAIL.send({
      to,
      from: cfg.emailFrom,
      subject: `Your Aggy Hooks code: ${code}`,
      text: `Your Aggy Hooks sign-in code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`,
      html: `<p>Your Aggy Hooks sign-in code is <strong style="font-size:1.4em;letter-spacing:.1em">${code}</strong>.</p><p>It expires in 10 minutes. If you did not request it, ignore this email.</p>`,
    });
    return true;
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'email_send_failed', error: String(err?.message ?? err) }));
    return false;
  }
}
