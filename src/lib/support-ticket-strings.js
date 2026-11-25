/**
 * Wording of the support ticket emails and in-app notices a company user gets, in the dashboard's
 * 12 languages (the language the ticket was opened in). Emails to support@ stay in English.
 * Owner style: no em/en dashes, no hyphenated words.
 */
export const SUPPORT_LANGS = ['en', 'ar', 'es', 'fr', 'hi', 'ja', 'pt', 'sw', 'tl', 'tr', 'ur', 'zh'];
export const RTL_LANGS = new Set(['ar', 'ur']);

const S = {
  ticket: ['Ticket', 'تذكرة', 'Ticket', 'Ticket', 'टिकट', 'チケット', 'Ticket', 'Tiketi', 'Ticket', 'Talep', 'ٹکٹ', '工单'],
  hi: ['Hi {{name}},', 'مرحبًا {{name}}،', 'Hola, {{name}}:', 'Bonjour {{name}},', 'नमस्ते {{name}},', '{{name}} 様', 'Olá {{name}},', 'Habari {{name}},', 'Kumusta {{name}},', 'Merhaba {{name}},', 'السلام علیکم {{name}}،', '{{name}}，您好：'],
  received_title: ['We received your ticket', 'وصلتنا تذكرتك', 'Recibimos tu ticket', 'Nous avons bien reçu votre ticket', 'हमें आपका टिकट मिल गया है', 'チケットを受け付けました', 'Recebemos o seu ticket', 'Tumepokea tiketi yako', 'Natanggap namin ang ticket mo', 'Talebinizi aldık', 'ہمیں آپ کا ٹکٹ مل گیا ہے', '我们已收到您的工单'],
  received_body: [
    'Thanks for getting in touch. Your ticket number is {{number}}. Our support team will reply as soon as they can, and we will email you when they do.',
    'شكرًا لتواصلك معنا. رقم تذكرتك هو {{number}}. سيرد فريق الدعم في أقرب وقت ممكن، وسنرسل لك بريدًا إلكترونيًا عند الرد.',
    'Gracias por escribirnos. El número de tu ticket es {{number}}. Nuestro equipo de soporte te responderá lo antes posible y te avisaremos por email cuando lo haga.',
    'Merci de nous avoir contactés. Le numéro de votre ticket est {{number}}. Notre équipe d’assistance vous répondra dès que possible et nous vous préviendrons par email.',
    'संपर्क करने के लिए धन्यवाद। आपका टिकट नंबर {{number}} है। हमारी सपोर्ट टीम जल्द से जल्द जवाब देगी, और जवाब आने पर हम आपको ईमेल करेंगे।',
    'お問い合わせありがとうございます。チケット番号は {{number}} です。サポートチームができるだけ早く返信し、返信があった際にはメールでお知らせします。',
    'Obrigado pelo contato. O número do seu ticket é {{number}}. Nossa equipe de suporte vai responder assim que possível e avisamos por email quando isso acontecer.',
    'Asante kwa kuwasiliana nasi. Namba ya tiketi yako ni {{number}}. Timu yetu ya usaidizi itajibu haraka iwezekanavyo, na tutakutumia barua pepe itakapojibu.',
    'Salamat sa pagsulat sa amin. Ang numero ng ticket mo ay {{number}}. Sasagot ang aming support team sa lalong madaling panahon, at padadalhan ka namin ng email kapag sumagot sila.',
    'Bize ulaştığınız için teşekkürler. Talep numaranız {{number}}. Destek ekibimiz en kısa sürede yanıt verecek, yanıt geldiğinde size haber vereceğiz.',
    'رابطہ کرنے کا شکریہ۔ آپ کا ٹکٹ نمبر {{number}} ہے۔ ہماری سپورٹ ٹیم جلد از جلد جواب دے گی، اور جواب آنے پر ہم آپ کو ای میل کریں گے۔',
    '感谢您联系我们。您的工单编号是 {{number}}。我们的支持团队会尽快回复，回复后我们会通过邮件通知您。'],
  subject_label: ['Subject', 'الموضوع', 'Asunto', 'Objet', 'विषय', '件名', 'Assunto', 'Mada', 'Paksa', 'Konu', 'موضوع', '主题'],
  view: ['Open the ticket', 'افتح التذكرة', 'Abrir el ticket', 'Ouvrir le ticket', 'टिकट खोलें', 'チケットを開く', 'Abrir o ticket', 'Fungua tiketi', 'Buksan ang ticket', 'Talebi aç', 'ٹکٹ کھولیں', '打开工单'],
  replied_title: ['Support replied to your ticket', 'ردّ فريق الدعم على تذكرتك', 'El equipo de soporte respondió a tu ticket', 'L’assistance a répondu à votre ticket', 'सपोर्ट टीम ने आपके टिकट का जवाब दिया', 'サポートからチケットに返信がありました', 'O suporte respondeu ao seu ticket', 'Timu ya usaidizi imejibu tiketi yako', 'Sumagot ang support sa ticket mo', 'Destek ekibi talebinizi yanıtladı', 'سپورٹ ٹیم نے آپ کے ٹکٹ کا جواب دیا', '支持团队回复了您的工单'],
  replied_intro: ['New reply on ticket {{number}}:', 'رد جديد على التذكرة {{number}}:', 'Nueva respuesta en el ticket {{number}}:', 'Nouvelle réponse sur le ticket {{number}} :', 'टिकट {{number}} पर नया जवाब:', 'チケット {{number}} への新しい返信：', 'Nova resposta no ticket {{number}}:', 'Jibu jipya kwenye tiketi {{number}}:', 'Bagong sagot sa ticket {{number}}:', '{{number}} numaralı talebe yeni yanıt:', 'ٹکٹ {{number}} پر نیا جواب:', '工单 {{number}} 有新回复：'],
  reply_hint: [
    'To answer, reply on the ticket in your dashboard so everything stays in one place.',
    'للرد، اكتب ردك على التذكرة من لوحة التحكم ليبقى كل شيء في مكان واحد.',
    'Para contestar, responde en el ticket desde tu panel y así todo queda en un solo lugar.',
    'Pour répondre, écrivez sur le ticket depuis votre tableau de bord : tout reste au même endroit.',
    'जवाब देने के लिए अपने डैशबोर्ड में टिकट पर लिखें, ताकि सब कुछ एक ही जगह रहे।',
    '返信するには、ダッシュボードのチケットから返信してください。やり取りが一か所にまとまります。',
    'Para responder, escreva no ticket pelo seu painel, assim fica tudo no mesmo lugar.',
    'Ili kujibu, andika kwenye tiketi kupitia dashibodi yako ili kila kitu kibaki sehemu moja.',
    'Para sumagot, sumagot sa ticket sa dashboard mo para nasa iisang lugar ang lahat.',
    'Yanıtlamak için panelinizdeki talebe yazın, böylece her şey tek yerde kalır.',
    'جواب دینے کے لیے اپنے ڈیش بورڈ میں ٹکٹ پر لکھیں تاکہ سب کچھ ایک جگہ رہے۔',
    '如需回复，请在控制台的工单中回复，所有内容都会保存在同一处。'],
  resolved_title: ['Your ticket is resolved', 'تم حل تذكرتك', 'Tu ticket está resuelto', 'Votre ticket est résolu', 'आपका टिकट हल हो गया है', 'チケットが解決済みになりました', 'Seu ticket está resolvido', 'Tiketi yako imetatuliwa', 'Nalutas na ang ticket mo', 'Talebiniz çözüldü', 'آپ کا ٹکٹ حل ہو گیا ہے', '您的工单已解决'],
  resolved_body: [
    'We marked ticket {{number}} as resolved. Still need help? Reply on the ticket and it opens again.',
    'اعتبرنا التذكرة {{number}} محلولة. هل ما زلت بحاجة إلى مساعدة؟ رد على التذكرة وستُفتح من جديد.',
    'Marcamos el ticket {{number}} como resuelto. ¿Aún necesitas ayuda? Responde en el ticket y se abrirá de nuevo.',
    'Nous avons marqué le ticket {{number}} comme résolu. Besoin d’aide encore ? Répondez sur le ticket et il sera rouvert.',
    'हमने टिकट {{number}} को हल किया हुआ चिह्नित किया है। अभी भी मदद चाहिए? टिकट पर जवाब दें, यह फिर से खुल जाएगा।',
    'チケット {{number}} を解決済みにしました。まだお困りの場合は、チケットに返信すると再度開かれます。',
    'Marcamos o ticket {{number}} como resolvido. Ainda precisa de ajuda? Responda no ticket e ele volta a abrir.',
    'Tumeweka tiketi {{number}} kuwa imetatuliwa. Bado unahitaji msaada? Jibu kwenye tiketi nayo itafunguka tena.',
    'Minarkahan naming nalutas na ang ticket {{number}}. Kailangan mo pa ba ng tulong? Sumagot sa ticket at magbubukas ito ulit.',
    '{{number}} numaralı talebi çözüldü olarak işaretledik. Hâlâ yardıma mı ihtiyacınız var? Talebe yanıt verin, yeniden açılsın.',
    'ہم نے ٹکٹ {{number}} کو حل شدہ قرار دیا ہے۔ اب بھی مدد چاہیے؟ ٹکٹ پر جواب دیں، یہ دوبارہ کھل جائے گا۔',
    '我们已将工单 {{number}} 标记为已解决。仍需要帮助？在工单中回复即可重新打开。'],
  resolved_also: [
    'We also marked this ticket as resolved. Reply on it if you still need help, and it opens again.',
    'واعتبرنا هذه التذكرة محلولة أيضًا. إن كنت ما زلت بحاجة إلى مساعدة فرد عليها وستُفتح من جديد.',
    'También marcamos este ticket como resuelto. Si aún necesitas ayuda, responde en él y se abrirá de nuevo.',
    'Nous avons aussi marqué ce ticket comme résolu. Si vous avez encore besoin d’aide, répondez dessus et il sera rouvert.',
    'हमने इस टिकट को हल किया हुआ भी चिह्नित किया है। अगर अभी भी मदद चाहिए तो इस पर जवाब दें, यह फिर से खुल जाएगा।',
    'このチケットは解決済みにしました。まだお困りの場合は返信すると再度開かれます。',
    'Também marcamos este ticket como resolvido. Se ainda precisar de ajuda, responda nele e ele volta a abrir.',
    'Pia tumeweka tiketi hii kuwa imetatuliwa. Ukihitaji msaada zaidi, ijibu nayo itafunguka tena.',
    'Minarkahan din naming nalutas na ang ticket na ito. Kung kailangan mo pa ng tulong, sumagot dito at magbubukas ito ulit.',
    'Bu talebi ayrıca çözüldü olarak işaretledik. Hâlâ yardıma ihtiyacınız varsa yanıt verin, yeniden açılsın.',
    'ہم نے اس ٹکٹ کو حل شدہ بھی قرار دیا ہے۔ اگر اب بھی مدد چاہیے تو اس پر جواب دیں، یہ دوبارہ کھل جائے گا۔',
    '我们也已将此工单标记为已解决。如仍需帮助，请回复，工单会重新打开。'],
  team: ['Traseallo Support', 'فريق دعم Traseallo', 'Soporte de Traseallo', 'Assistance Traseallo', 'Traseallo सपोर्ट', 'Traseallo サポート', 'Suporte Traseallo', 'Usaidizi wa Traseallo', 'Traseallo Support', 'Traseallo Destek', 'Traseallo سپورٹ', 'Traseallo 支持团队'],
  files: ['Files attached: {{count}}', 'الملفات المرفقة: {{count}}', 'Archivos adjuntos: {{count}}', 'Fichiers joints : {{count}}', 'संलग्न फ़ाइलें: {{count}}', '添付ファイル：{{count}} 件', 'Arquivos anexados: {{count}}', 'Faili zilizoambatishwa: {{count}}', 'Mga file na kalakip: {{count}}', 'Ekli dosyalar: {{count}}', 'منسلک فائلیں: {{count}}', '附件：{{count}} 个'],
  n_reply: ['Support replied to ticket {{number}}', 'ردّ فريق الدعم على التذكرة {{number}}', 'Soporte respondió al ticket {{number}}', 'L’assistance a répondu au ticket {{number}}', 'सपोर्ट ने टिकट {{number}} का जवाब दिया', 'サポートがチケット {{number}} に返信しました', 'O suporte respondeu ao ticket {{number}}', 'Timu ya usaidizi imejibu tiketi {{number}}', 'Sumagot ang support sa ticket {{number}}', 'Destek {{number}} numaralı talebi yanıtladı', 'سپورٹ نے ٹکٹ {{number}} کا جواب دیا', '支持团队回复了工单 {{number}}'],
  n_in_progress: ['Ticket {{number}} is in progress', 'التذكرة {{number}} قيد المعالجة', 'El ticket {{number}} está en curso', 'Le ticket {{number}} est en cours', 'टिकट {{number}} पर काम चल रहा है', 'チケット {{number}} は対応中です', 'O ticket {{number}} está em andamento', 'Tiketi {{number}} inashughulikiwa', 'Inaasikaso na ang ticket {{number}}', '{{number}} numaralı talep işleniyor', 'ٹکٹ {{number}} پر کام جاری ہے', '工单 {{number}} 正在处理中'],
  n_waiting: ['Ticket {{number}} is waiting for your reply', 'التذكرة {{number}} بانتظار ردك', 'El ticket {{number}} espera tu respuesta', 'Le ticket {{number}} attend votre réponse', 'टिकट {{number}} आपके जवाब का इंतज़ार कर रहा है', 'チケット {{number}} はお客様の返信待ちです', 'O ticket {{number}} aguarda sua resposta', 'Tiketi {{number}} inasubiri jibu lako', 'Hinihintay ng ticket {{number}} ang sagot mo', '{{number}} numaralı talep yanıtınızı bekliyor', 'ٹکٹ {{number}} آپ کے جواب کا منتظر ہے', '工单 {{number}} 正在等待您的回复'],
  n_resolved: ['Ticket {{number}} is resolved', 'تم حل التذكرة {{number}}', 'El ticket {{number}} está resuelto', 'Le ticket {{number}} est résolu', 'टिकट {{number}} हल हो गया है', 'チケット {{number}} は解決済みです', 'O ticket {{number}} está resolvido', 'Tiketi {{number}} imetatuliwa', 'Nalutas na ang ticket {{number}}', '{{number}} numaralı talep çözüldü', 'ٹکٹ {{number}} حل ہو گیا ہے', '工单 {{number}} 已解决'],
  n_closed: ['Ticket {{number}} is closed', 'تم إغلاق التذكرة {{number}}', 'El ticket {{number}} está cerrado', 'Le ticket {{number}} est fermé', 'टिकट {{number}} बंद हो गया है', 'チケット {{number}} はクローズされました', 'O ticket {{number}} está fechado', 'Tiketi {{number}} imefungwa', 'Sarado na ang ticket {{number}}', '{{number}} numaralı talep kapatıldı', 'ٹکٹ {{number}} بند ہو گیا ہے', '工单 {{number}} 已关闭'],
  n_open: ['Ticket {{number}} is open again', 'أُعيد فتح التذكرة {{number}}', 'El ticket {{number}} está abierto de nuevo', 'Le ticket {{number}} est rouvert', 'टिकट {{number}} फिर से खुल गया है', 'チケット {{number}} が再度開かれました', 'O ticket {{number}} voltou a abrir', 'Tiketi {{number}} imefunguliwa tena', 'Bukas ulit ang ticket {{number}}', '{{number}} numaralı talep yeniden açıldı', 'ٹکٹ {{number}} دوبارہ کھل گیا ہے', '工单 {{number}} 已重新打开'],
};

/** The text for `key` in `lang` (English when the language is unknown), with {{name}} values filled in */
export function supportText(lang, key, vars = {}) {
  const i = Math.max(0, SUPPORT_LANGS.indexOf(lang));
  const row = S[key];
  const text = row ? (row[i] || row[0]) : key;
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? ''));
}

export const SUPPORT_STRING_KEYS = Object.keys(S);
export const SUPPORT_STRINGS = S;
