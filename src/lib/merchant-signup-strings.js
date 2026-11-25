/**
 * Wording of the merchant sign up emails and notices (release 1.8e, R26), in the dashboard's 12 languages:
 *  - the confirm email a merchant gets after signing up through a company link (their sign up language), and the
 *    password reset email (Forgot password) in the same language;
 *  - the bell and the email the company's merchant team gets once that sign up confirms its email (the company's
 *    language, Settings default_language).
 * The OK and decline emails use the text the dashboard writes, so only their button and footer live here.
 * Owner style: no em or en dashes, no hyphenated words; simple Gulf Arabic in titles and messages, clear professional
 * Arabic on buttons. No imports, so role-areas.js and checks can read it on its own.
 */
export const SIGNUP_LANGS = ['en', 'ar', 'es', 'fr', 'hi', 'ja', 'pt', 'sw', 'tl', 'tr', 'ur', 'zh'];
export const RTL_LANGS = new Set(['ar', 'ur']);

/** One of the 12 languages for a code such as 'ar', 'ar-AE', 'pt_BR' or 'fil', else null */
export function pickLang(value) {
  const s = String(value ?? '').trim().replace(/"/g, '').toLowerCase();
  const m = /^([a-z]{2,3})(?:[_-][a-z0-9]{1,8})*$/.exec(s);
  if (!m) return null;
  const code = m[1] === 'fil' ? 'tl' : m[1];
  return SIGNUP_LANGS.includes(code) ? code : null;
}

const S = {
  // The confirm email (company look, the sign up language)
  confirm_subject: ['Confirm your email for {{company}}', 'أكّد إيميلك للتسجيل مع {{company}}', 'Confirma tu correo para {{company}}', 'Confirmez votre email pour {{company}}', '{{company}} के लिए अपना ईमेल कन्फ़र्म करें', '{{company}}：メールアドレスを確認してください', 'Confirme seu email para {{company}}', 'Thibitisha barua pepe yako kwa {{company}}', 'Kumpirmahin ang email mo para sa {{company}}', '{{company}} kaydınız için mail adresinizi onaylayın', '{{company}} کے لیے اپنی ای میل کی تصدیق کریں', '请确认您在 {{company}} 注册的邮箱'],
  confirm_title: ['Confirm your email', 'أكّد إيميلك', 'Confirma tu correo', 'Confirmez votre email', 'अपना ईमेल कन्फ़र्म करें', 'メールアドレスの確認', 'Confirme seu email', 'Thibitisha barua pepe yako', 'Kumpirmahin ang email mo', 'Mail adresinizi onaylayın', 'اپنی ای میل کی تصدیق کریں', '确认您的邮箱'],
  hi: ['Hi {{name}},', 'مرحبا {{name}}،', 'Hola, {{name}}:', 'Bonjour {{name}},', 'नमस्ते {{name}},', '{{name}} 様', 'Olá {{name}},', 'Habari {{name}},', 'Kumusta {{name}},', 'Merhaba {{name}},', 'السلام علیکم {{name}}،', '{{name}}，您好：'],
  confirm_body: [
    'Thanks for signing up with {{company}}. Confirm your email with the button below. {{company}} then checks your details.',
    'شكرا لتسجيلك مع {{company}}. أكّد إيميلك من الزر تحت. بعدها {{company}} تراجع بياناتك.',
    'Gracias por registrarte con {{company}}. Confirma tu correo con el botón de abajo. Después {{company}} revisa tus datos.',
    'Merci pour votre inscription chez {{company}}. Confirmez votre email avec le bouton plus bas. {{company}} vérifie ensuite vos informations.',
    '{{company}} के साथ साइन अप करने के लिए धन्यवाद। नीचे दिए बटन से अपना ईमेल कन्फ़र्म करें। इसके बाद {{company}} की टीम आपकी जानकारी जाँचेगी।',
    '{{company}} にご登録いただきありがとうございます。下のボタンからメールアドレスを確認してください。その後 {{company}} が登録内容を確認します。',
    'Obrigado por se cadastrar na {{company}}. Confirme seu email pelo botão abaixo. Depois a {{company}} confere seus dados.',
    'Asante kwa kujisajili na {{company}}. Thibitisha barua pepe yako kwa kitufe kilicho hapa chini. Kisha {{company}} watakagua taarifa zako.',
    'Salamat sa pagpaparehistro sa {{company}}. Kumpirmahin ang email mo gamit ang button sa ibaba. Pagkatapos, susuriin ng {{company}} ang mga detalye mo.',
    '{{company}} kaydınız için teşekkürler. Aşağıdaki düğmeyle mail adresinizi onaylayın. Ardından {{company}} bilgilerinizi kontrol eder.',
    '{{company}} کے ساتھ سائن اپ کرنے کا شکریہ۔ نیچے دیے گئے بٹن سے اپنی ای میل کی تصدیق کریں۔ اس کے بعد {{company}} آپ کی تفصیلات چیک کرے گی۔',
    '感谢您在 {{company}} 注册。请点击下方按钮确认您的邮箱。之后 {{company}} 会审核您的资料。'],
  // The same email for a merchant the company already OK'd (an old sign up asking for the link again): no OK to wait for
  confirm_body_ready: [
    'Thanks for signing up with {{company}}. Confirm your email with the button below.',
    'شكرا لتسجيلك مع {{company}}. أكّد إيميلك من الزر تحت.',
    'Gracias por registrarte con {{company}}. Confirma tu correo con el botón de abajo.',
    'Merci pour votre inscription chez {{company}}. Confirmez votre email avec le bouton plus bas.',
    '{{company}} के साथ साइन अप करने के लिए धन्यवाद। नीचे दिए बटन से अपना ईमेल कन्फ़र्म करें।',
    '{{company}} にご登録いただきありがとうございます。下のボタンからメールアドレスを確認してください。',
    'Obrigado por se cadastrar na {{company}}. Confirme seu email pelo botão abaixo.',
    'Asante kwa kujisajili na {{company}}. Thibitisha barua pepe yako kwa kitufe kilicho hapa chini.',
    'Salamat sa pagpaparehistro sa {{company}}. Kumpirmahin ang email mo gamit ang button sa ibaba.',
    '{{company}} kaydınız için teşekkürler. Aşağıdaki düğmeyle mail adresinizi onaylayın.',
    '{{company}} کے ساتھ سائن اپ کرنے کا شکریہ۔ نیچے دیے گئے بٹن سے اپنی ای میل کی تصدیق کریں۔',
    '感谢您在 {{company}} 注册。请点击下方按钮确认您的邮箱。'],
  confirm_expiry: ['The link works for 24 hours.', 'الرابط يشتغل 24 ساعة.', 'El enlace funciona durante 24 horas.', 'Le lien fonctionne pendant 24 heures.', 'यह लिंक 24 घंटे तक काम करेगा।', 'このリンクの有効期限は24時間です。', 'O link funciona por 24 horas.', 'Kiungo hiki kinafanya kazi kwa saa 24.', 'Gumagana ang link nang 24 na oras.', 'Bağlantı 24 saat geçerlidir.', 'یہ لنک 24 گھنٹے تک کام کرے گا۔', '链接 24 小时内有效。'],
  confirm_button: ['Confirm my email', 'تأكيد البريد الإلكتروني', 'Confirmar mi correo', 'Confirmer mon email', 'मेरा ईमेल कन्फ़र्म करें', 'メールアドレスを確認する', 'Confirmar meu email', 'Thibitisha barua pepe yangu', 'Kumpirmahin ang email ko', 'Mail adresimi onayla', 'میری ای میل کی تصدیق کریں', '确认我的邮箱'],
  // Footer of the emails sent under the company's own brand (confirm, OK and decline)
  sent_by: ['Sent by {{company}}.', 'مرسلة من {{company}}.', 'Enviado por {{company}}.', 'Envoyé par {{company}}.', '{{company}} द्वारा भेजा गया।', 'このメールは {{company}} から送信されました。', 'Enviado por {{company}}.', 'Imetumwa na {{company}}.', 'Ipinadala ng {{company}}.', '{{company}} tarafından gönderildi.', '{{company}} کی جانب سے بھیجی گئی۔', '本邮件由 {{company}} 发送。'],
  // The OK email's button when the dashboard sends none
  portal_button: ['Open your portal', 'فتح البوابة', 'Abrir tu portal', 'Ouvrir votre portail', 'अपना पोर्टल खोलें', 'ポータルを開く', 'Abrir seu portal', 'Fungua lango lako', 'Buksan ang portal mo', 'Portalınızı açın', 'اپنا پورٹل کھولیں', '打开您的门户'],

  // The password reset email (Forgot password on the sign in page; a reset link also confirms a sign up's email): the
  // language they signed up in, else English. The portal names the merchant comerciante (es, pt) and マーチャント (ja)
  reset_subject: ['Reset your merchant password', 'غيّر كلمة المرور لحساب التاجر', 'Restablece la contraseña de tu cuenta de comerciante', 'Réinitialisez le mot de passe de votre compte marchand', 'अपने व्यापारी खाते का पासवर्ड रीसेट करें', 'マーチャントアカウントのパスワード再設定', 'Redefina a senha da sua conta de comerciante', 'Weka upya nenosiri la akaunti yako ya mfanyabiashara', 'Palitan ang password ng merchant account mo', 'Satıcı hesabınızın şifresini sıfırlayın', 'اپنے مرچنٹ اکاؤنٹ کا پاس ورڈ ری سیٹ کریں', '重置您的商户账户密码'],
  reset_title: ['Reset Your Password', 'اختر كلمة مرور جديدة', 'Restablece tu contraseña', 'Réinitialisez votre mot de passe', 'अपना पासवर्ड रीसेट करें', 'パスワードの再設定', 'Redefina sua senha', 'Weka upya nenosiri lako', 'Palitan ang password mo', 'Şifrenizi sıfırlayın', 'اپنا پاس ورڈ ری سیٹ کریں', '重置密码'],
  reset_body: ['We received a request to reset your merchant account password.', 'وصلنا طلب لتغيير كلمة المرور لحساب التاجر حقك.', 'Recibimos una solicitud para restablecer la contraseña de tu cuenta de comerciante.', 'Nous avons reçu une demande de réinitialisation du mot de passe de votre compte marchand.', 'हमें आपके व्यापारी खाते का पासवर्ड रीसेट करने का अनुरोध मिला है।', 'マーチャントアカウントのパスワード再設定のリクエストを受け付けました。', 'Recebemos um pedido para redefinir a senha da sua conta de comerciante.', 'Tumepokea ombi la kuweka upya nenosiri la akaunti yako ya mfanyabiashara.', 'Nakatanggap kami ng kahilingan na palitan ang password ng merchant account mo.', 'Satıcı hesabınızın şifresini sıfırlama isteği aldık.', 'ہمیں آپ کے مرچنٹ اکاؤنٹ کا پاس ورڈ ری سیٹ کرنے کی درخواست ملی ہے۔', '我们收到了重置您商户账户密码的请求。'],
  reset_action: ['Click the button below to set a new password.', 'اختر كلمة مرور جديدة من الزر تحت.', 'Usa el botón de abajo para crear una contraseña nueva.', 'Choisissez un nouveau mot de passe avec le bouton plus bas.', 'नया पासवर्ड बनाने के लिए नीचे दिए बटन पर क्लिक करें।', '下のボタンから新しいパスワードを設定してください。', 'Use o botão abaixo para criar uma nova senha.', 'Tumia kitufe kilicho hapa chini kuweka nenosiri jipya.', 'Gamitin ang button sa ibaba para magtakda ng bagong password.', 'Yeni bir şifre belirlemek için aşağıdaki düğmeyi kullanın.', 'نیا پاس ورڈ بنانے کے لیے نیچے دیے گئے بٹن پر کلک کریں۔', '请点击下方按钮设置新密码。'],
  reset_expiry: ['This link expires in 1 hour.', 'الرابط يشتغل ساعة وحدة.', 'El enlace funciona durante 1 hora.', 'Le lien fonctionne pendant 1 heure.', 'यह लिंक 1 घंटे तक काम करेगा।', 'このリンクの有効期限は1時間です。', 'O link funciona por 1 hora.', 'Kiungo hiki kinafanya kazi kwa saa moja.', 'Gumagana ang link nang isang oras.', 'Bağlantı 1 saat geçerlidir.', 'یہ لنک ایک گھنٹے تک کام کرے گا۔', '链接 1 小时内有效。'],
  reset_ignore: ['If you didn’t request this, you can safely ignore this email.', 'إذا ما طلبت هذا، تجاهل الإيميل وكلمة المرور ما بتتغير.', 'Si no lo pediste, puedes ignorar este correo y tu contraseña no cambia.', 'Si vous n’avez rien demandé, ignorez cet email : votre mot de passe ne change pas.', 'अगर आपने यह अनुरोध नहीं किया है, तो इस ईमेल को अनदेखा कर दें। आपका पासवर्ड नहीं बदलेगा।', 'お心当たりがない場合は、このメールを無視してください。パスワードは変わりません。', 'Se não foi você que pediu, ignore este email. Sua senha não muda.', 'Kama hukuomba hili, puuza barua pepe hii. Nenosiri lako halitabadilika.', 'Kung hindi ikaw ang humiling nito, balewalain ang email na ito. Hindi magbabago ang password mo.', 'Bu isteği siz yapmadıysanız bu maili görmezden gelin. Şifreniz değişmez.', 'اگر آپ نے یہ درخواست نہیں کی تو اس ای میل کو نظر انداز کر دیں۔ آپ کا پاس ورڈ نہیں بدلے گا۔', '如果这不是您本人的操作，请忽略此邮件，您的密码不会改变。'],
  reset_button: ['Reset Password', 'إعادة تعيين كلمة المرور', 'Restablecer contraseña', 'Réinitialiser le mot de passe', 'पासवर्ड रीसेट करें', 'パスワードをリセット', 'Redefinir senha', 'Weka upya nenosiri', 'Palitan ang password', 'Şifreyi sıfırla', 'پاس ورڈ ری سیٹ کریں', '重置密码'],

  // The team's bell (company language)
  bell_title: ['New merchant sign up', 'تسجيل تاجر جديد', 'Nuevo registro de comercio', 'Nouvelle inscription de marchand', 'नए व्यापारी का साइन अप', '新しい加盟店の登録', 'Novo cadastro de lojista', 'Usajili mpya wa mfanyabiashara', 'Bagong merchant na nagparehistro', 'Yeni satıcı kaydı', 'نئے مرچنٹ کا سائن اپ', '新商户注册'],
  bell_body: [
    '{{name}} signed up through your link and waits for your OK.',
    '{{name}} سجّل من رابطك وينتظر موافقتك.',
    '{{name}} se registró con tu enlace y espera tu aprobación.',
    '{{name}} s’est inscrit avec votre lien et attend votre accord.',
    '{{name}} ने आपके लिंक से साइन अप किया है और आपकी मंज़ूरी का इंतज़ार है।',
    '{{name}} があなたのリンクから登録し、承認を待っています。',
    '{{name}} se cadastrou pelo seu link e aguarda a sua aprovação.',
    '{{name}} amejisajili kupitia kiungo chako na anasubiri idhini yako.',
    'Nagparehistro ang {{name}} gamit ang link mo at naghihintay na aprubahan mo.',
    '{{name}} bağlantınızla kayıt oldu ve onayınızı bekliyor.',
    '{{name}} نے آپ کے لنک سے سائن اپ کیا ہے اور آپ کی منظوری کا انتظار ہے۔',
    '{{name}} 通过您的链接注册，正在等待您的批准。'],

  // The team's email (Traseallo look, company language)
  team_subject: ['New merchant sign up: {{name}}', 'تسجيل تاجر جديد: {{name}}', 'Nuevo registro de comercio: {{name}}', 'Nouvelle inscription de marchand : {{name}}', 'नए व्यापारी का साइन अप: {{name}}', '新しい加盟店の登録：{{name}}', 'Novo cadastro de lojista: {{name}}', 'Usajili mpya wa mfanyabiashara: {{name}}', 'Bagong merchant na nagparehistro: {{name}}', 'Yeni satıcı kaydı: {{name}}', 'نئے مرچنٹ کا سائن اپ: {{name}}', '新商户注册：{{name}}'],
  team_title: ['{{name}} waits for your OK', '{{name}} ينتظر موافقتك', '{{name}} espera tu aprobación', '{{name}} attend votre accord', '{{name}} को आपकी मंज़ूरी का इंतज़ार है', '{{name}} が承認を待っています', '{{name}} aguarda a sua aprovação', '{{name}} anasubiri idhini yako', 'Naghihintay ang {{name}} na aprubahan mo', '{{name}} onayınızı bekliyor', '{{name}} کو آپ کی منظوری کا انتظار ہے', '{{name}} 正在等待您的批准'],
  team_body: [
    '{{name}} signed up through your merchant link and confirmed their email.',
    '{{name}} سجّل من رابط التجار حقك وأكّد إيميله.',
    '{{name}} se registró con tu enlace para comercios y confirmó su correo.',
    '{{name}} s’est inscrit avec votre lien marchand et a confirmé son email.',
    '{{name}} ने आपके व्यापारी लिंक से साइन अप किया और अपना ईमेल कन्फ़र्म कर दिया है।',
    '{{name}} が加盟店用リンクから登録し、メールアドレスを確認しました。',
    '{{name}} se cadastrou pelo seu link de lojistas e confirmou o email.',
    '{{name}} amejisajili kupitia kiungo chako cha wafanyabiashara na amethibitisha barua pepe yake.',
    'Nagparehistro ang {{name}} gamit ang link mo para sa mga merchant at nakumpirma na nila ang email nila.',
    '{{name}} satıcı bağlantınızla kayıt oldu ve mail adresini onayladı.',
    '{{name}} نے آپ کے مرچنٹ لنک سے سائن اپ کیا اور اپنی ای میل کی تصدیق کر دی ہے۔',
    '{{name}} 通过您的商户链接注册，并已确认邮箱。'],
  team_contact: ['Contact: {{details}}.', 'للتواصل: {{details}}.', 'Contacto: {{details}}.', 'Contact : {{details}}.', 'संपर्क: {{details}}।', '連絡先：{{details}}。', 'Contato: {{details}}.', 'Mawasiliano: {{details}}.', 'Kontak: {{details}}.', 'İletişim: {{details}}.', 'رابطہ: {{details}}۔', '联系方式：{{details}}。'],
  team_phone_note: ['Their phone isn’t checked yet.', 'رقم الجوال ما تم التحقق منه للحين.', 'Su teléfono aún no está verificado.', 'Son téléphone n’est pas encore vérifié.', 'उनका फ़ोन नंबर अभी जाँचा नहीं गया है।', '電話番号はまだ確認されていません。', 'O telefone ainda não foi verificado.', 'Namba yao ya simu bado haijathibitishwa.', 'Hindi pa nasusuri ang telepono nila.', 'Telefon numarası henüz doğrulanmadı.', 'ان کا فون نمبر ابھی چیک نہیں ہوا۔', '其电话号码尚未验证。'],
  team_button: ['Open in Merchants', 'فتح صفحة التجار', 'Abrir en Clientes', 'Ouvrir dans Clients', 'क्लाइंट में खोलें', '顧客ページで開く', 'Abrir em Clientes', 'Fungua kwenye Wateja', 'Buksan sa Mga Client', 'Müşteriler sayfasında aç', 'کلائنٹس میں کھولیں', '在客户页面中打开'],
  // Between the contact person, phone and email in team_contact
  list_sep: [', ', '، ', ', ', ', ', ', ', '、', ', ', ', ', ', ', ', ', '، ', '、'],
};

/** The text for `key` in `lang` (English when the language is unknown), with {{name}} values filled in */
export function signupText(lang, key, vars = {}) {
  const i = Math.max(0, SIGNUP_LANGS.indexOf(pickLang(lang) || 'en'));
  const row = S[key];
  const text = row ? (row[i] || row[0]) : key;
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
}

export const SIGNUP_STRING_KEYS = Object.keys(S);
export const SIGNUP_STRINGS = S;
