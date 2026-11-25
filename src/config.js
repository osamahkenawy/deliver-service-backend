// Configuration - Copy to .env for production
export const config = {
  port: process.env.PORT || 4001,
  nodeEnv: process.env.NODE_ENV || 'development',
  env: process.env.NODE_ENV || 'development',

  // Database
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'RootPassword123!',
    database: process.env.DB_NAME || 'traseallo_delivery',
  },

  // JWT
  jwt: {
    secret: process.env.JWT_SECRET || 'traseallo_delivery_secret_2026',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },

  // CORS
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',

  // Super admin inbox for platform alerts (billing digest, payment failures, new signups)
  superAdminEmail: process.env.SUPER_ADMIN_EMAIL || 'osamaalaa133@gmail.com',

  // Email (Office 365 / SMTP)
  smtp: {
    host:     process.env.EMAIL_HOST     || process.env.SMTP_HOST  || 'smtp.office365.com',
    port:     parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587'),
    user:     process.env.EMAIL_USER     || process.env.SMTP_USER  || '',
    pass:     process.env.EMAIL_PASS     || process.env.SMTP_PASS  || '',
    from:     process.env.EMAIL_FROM     || process.env.SMTP_USER  || '',
    fromName: process.env.EMAIL_NAME     || 'Traseallo',
    secure:   (process.env.EMAIL_SECURE  || 'false') === 'true',
    tls:      (process.env.EMAIL_TLS     || 'true')  === 'true',
    // Where customer replies go (e.g. support@) — set on every email when present
    replyTo:  process.env.EMAIL_REPLY_TO || '',
  },

  // Second mailbox for account & billing emails (trial, subscription, platform messages).
  // Same SMTP server as above; when unset, those emails go out from the main mailbox.
  supportSmtp: {
    user:     process.env.SUPPORT_EMAIL_USER || '',
    pass:     process.env.SUPPORT_EMAIL_PASS || '',
    from:     process.env.SUPPORT_EMAIL_FROM || process.env.SUPPORT_EMAIL_USER || '',
  },

  // WhatsApp / SMS (Twilio)
  twilio: {
    accountSid:   process.env.TWILIO_ACCOUNT_SID || process.env.TWILIO_SID   || '',
    authToken:    process.env.TWILIO_AUTH_TOKEN   || process.env.TWILIO_TOKEN || '',
    whatsappFrom: process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+14155238886',
    smsFrom:      process.env.TWILIO_SMS_FROM      || process.env.TWILIO_FROM || '',
  },

  // Push Notifications (Web Push / VAPID)
  push: {
    publicKey:  process.env.VAPID_PUBLIC_KEY  || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    subject:    process.env.VAPID_SUBJECT     || 'mailto:noreply@traseallo.com',
  },
};

