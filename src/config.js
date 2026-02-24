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
    database: process.env.DB_NAME || 'trasealla_delivery',
  },

  // JWT
  jwt: {
    secret: process.env.JWT_SECRET || 'trasealla_delivery_secret_2026',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },

  // CORS
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',

  // Email (Office 365 / SMTP)
  smtp: {
    host:     process.env.EMAIL_HOST     || process.env.SMTP_HOST  || 'smtp.office365.com',
    port:     parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587'),
    user:     process.env.EMAIL_USER     || process.env.SMTP_USER  || '',
    pass:     process.env.EMAIL_PASS     || process.env.SMTP_PASS  || '',
    from:     process.env.EMAIL_FROM     || process.env.SMTP_USER  || '',
    fromName: process.env.EMAIL_NAME     || 'Trasealla Solutions',
    secure:   (process.env.EMAIL_SECURE  || 'false') === 'true',
    tls:      (process.env.EMAIL_TLS     || 'true')  === 'true',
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
    subject:    process.env.VAPID_SUBJECT     || 'mailto:noreply@trasealla.com',
  },

  // Google Maps
  googleMaps: {
    apiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  },
};

