// SMTP mail (task 03) via nodemailer, configured only from the environment:
// SMTP_HOST/PORT with optional SMTP_USER/SMTP_PASS/SMTP_FROM. Without
// SMTP_HOST the mailer logs to stdout instead of sending, so local runs
// without a relay stay functional.
import nodemailer from 'nodemailer';

function intEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function createMailer({
  host = process.env.SMTP_HOST,
  port = intEnv('SMTP_PORT', 1025),
  user = process.env.SMTP_USER,
  pass = process.env.SMTP_PASS,
  from = process.env.SMTP_FROM || 'Evvy <no-reply@evvy.app>',
} = {}) {
  if (!host) {
    return {
      transport: 'console',
      async sendMail(mail) {
        console.log(`[evvy] mail (no SMTP_HOST set) to=${mail.to} subject="${mail.subject}"\n${mail.text}`);
        return { accepted: [mail.to], rejected: [] };
      },
    };
  }

  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: user ? { user, pass } : undefined,
  });

  return {
    transport: 'smtp',
    async sendMail(mail) {
      return transport.sendMail({ from, ...mail });
    },
  };
}
