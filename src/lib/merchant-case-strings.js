/**
 * merchant-case-strings.js: the server's words for merchant Cases (release 1.8f-f, DESIGN-f R7, R22, R26, R27, R33), in the
 * dashboard's 12 languages (the signupText pattern, lib/merchant-signup-strings.js):
 *   - case titles, built from the kind and the order number, the day or the reference (R7), the same rule as the page;
 *   - the case credit words on statements and payouts, the English fallbacks of the PDF labels (R22);
 *   - the emails to the merchant (opened, reply, closed), the Send on WhatsApp text, the hold reason and the driver note.
 * Placeholders are {{name}}. Owner style: no em or en dashes, no hyphenated words, neutral "their"; simple Gulf Arabic in
 * titles and messages, professional words on buttons, المبالغ for money and تحويل for a payout. Never throws.
 * Rows follow SIGNUP_LANGS: en, ar, es, fr, hi, ja, pt, sw, tl, tr, ur, zh.
 */
import { pickLang, SIGNUP_LANGS } from './merchant-signup-strings.js';

const LRI = String.fromCodePoint(0x2066);
const PDI = String.fromCodePoint(0x2069);
const ISOLATED = new Set(['ar', 'ur']);

const S = {
  // Statements and payouts (BE-B reads these; the PDFs fall back to the English row)
  kind_case_credit: ['Case credit', 'مبلغ بلاغ', 'Crédito por caso', 'Crédit de dossier', 'केस क्रेडिट', '案件クレジット', 'Crédito de caso', 'Fidia ya kesi', 'Credit ng kaso', 'Vaka alacağı', 'کیس کی رقم', '案件补偿'],
  case_line: ['Case {{number}}: {{title}}', 'بلاغ {{number}}: {{title}}', 'Caso {{number}}: {{title}}', 'Dossier {{number}} : {{title}}', 'केस {{number}}: {{title}}', '案件 {{number}}：{{title}}', 'Caso {{number}}: {{title}}', 'Kesi {{number}}: {{title}}', 'Kaso {{number}}: {{title}}', 'Vaka {{number}}: {{title}}', 'کیس {{number}}: {{title}}', '案件 {{number}}：{{title}}'],
  memo_cases_plus: ['plus case credits {{amount}}', 'مع مبالغ البلاغات {{amount}}', 'más créditos por casos {{amount}}', 'plus crédits de dossiers {{amount}}', 'साथ में केस क्रेडिट {{amount}}', '案件クレジット {{amount}} を加算', 'mais créditos de casos {{amount}}', 'pamoja na fidia za kesi {{amount}}', 'kasama ang mga credit ng kaso {{amount}}', 'artı vaka alacakları {{amount}}', 'ساتھ میں کیس کی رقوم {{amount}}', '另加案件补偿 {{amount}}'],
  now_case_credits: ['Case credits not paid out yet', 'مبالغ بلاغات بانتظار التحويل', 'Créditos por casos aún no pagados', 'Crédits de dossiers pas encore versés', 'केस क्रेडिट जो अभी तक भुगतान नहीं हुए', 'まだ支払われていない案件クレジット', 'Créditos de casos ainda não pagos', 'Fidia za kesi ambazo bado hazijalipwa', 'Mga credit ng kaso na hindi pa naibabayad', 'Henüz ödenmemiş vaka alacakları', 'کیس کی رقوم جو ابھی ادا نہیں ہوئیں', '尚未支付的案件补偿'],
  sum_cases: ['Case credits · {{count}}', 'مبالغ البلاغات · {{count}}', 'Créditos por casos · {{count}}', 'Crédits de dossiers · {{count}}', 'केस क्रेडिट · {{count}}', '案件クレジット · {{count}}', 'Créditos de casos · {{count}}', 'Fidia za kesi · {{count}}', 'Mga credit ng kaso · {{count}}', 'Vaka alacakları · {{count}}', 'کیس کی رقوم · {{count}}', '案件补偿 · {{count}}'],

  // Titles (R7): ref = the order number, else the reference the team typed
  title_missing_cash: ['Missing cash on {{order}}', 'مبالغ ناقصة في {{order}}', 'Falta efectivo en {{order}}', 'Espèces manquantes sur {{order}}', '{{order}} पर नकद कम', '{{order}} の現金不足', 'Dinheiro em falta em {{order}}', 'Pesa taslimu pungufu kwenye {{order}}', 'Kulang na cash sa {{order}}', '{{order}} için eksik nakit', '{{order}} پر کیش کم', '{{order}} 现金短缺'],
  title_late_pickup: ['Late pickup on {{day}}', 'استلام متأخر يوم {{day}}', 'Recogida tardía el {{day}}', 'Collecte en retard le {{day}}', '{{day}} को देर से पिकअप', '{{day}} の集荷遅れ', 'Coleta atrasada em {{day}}', 'Kuchelewa kuchukua mzigo {{day}}', 'Huling pickup noong {{day}}', '{{day}} tarihinde geciken teslim alma', '{{day}} کو تاخیر سے پک اپ', '{{day}} 取件延误'],
  title_late_pickup_plain: ['Late pickup', 'استلام متأخر', 'Recogida tardía', 'Collecte en retard', 'देर से पिकअप', '集荷遅れ', 'Coleta atrasada', 'Kuchelewa kuchukua mzigo', 'Huling pickup', 'Geciken teslim alma', 'تاخیر سے پک اپ', '取件延误'],
  title_damaged: ['Damaged parcel {{order}}', 'طرد متضرر {{order}}', 'Paquete dañado {{order}}', 'Colis endommagé {{order}}', 'क्षतिग्रस्त पार्सल {{order}}', '破損した荷物 {{order}}', 'Encomenda danificada {{order}}', 'Kifurushi kilichoharibika {{order}}', 'Sirang parcel {{order}}', 'Hasarlı paket {{order}}', 'خراب پارسل {{order}}', '包裹损坏 {{order}}'],
  title_lost: ['Lost parcel {{order}}', 'طرد مفقود {{order}}', 'Paquete perdido {{order}}', 'Colis perdu {{order}}', 'खोया हुआ पार्सल {{order}}', '紛失した荷物 {{order}}', 'Encomenda perdida {{order}}', 'Kifurushi kilichopotea {{order}}', 'Nawawalang parcel {{order}}', 'Kayıp paket {{order}}', 'گم شدہ پارسل {{order}}', '包裹丢失 {{order}}'],
  title_wrong_price: ['Wrong price on {{ref}}', 'سعر غلط في {{ref}}', 'Precio incorrecto en {{ref}}', 'Mauvais prix sur {{ref}}', '{{ref}} पर गलत कीमत', '{{ref}} の料金間違い', 'Preço errado em {{ref}}', 'Bei isiyo sahihi kwenye {{ref}}', 'Maling presyo sa {{ref}}', '{{ref}} için yanlış fiyat', '{{ref}} پر غلط قیمت', '{{ref}} 价格错误'],
  title_wrong_price_plain: ['Wrong price', 'سعر غلط', 'Precio incorrecto', 'Mauvais prix', 'गलत कीमत', '料金間違い', 'Preço errado', 'Bei isiyo sahihi', 'Maling presyo', 'Yanlış fiyat', 'غلط قیمت', '价格错误'],
  title_other: ['Something else on {{ref}}', 'شي ثاني في {{ref}}', 'Otro asunto sobre {{ref}}', 'Autre sujet sur {{ref}}', '{{ref}} पर कुछ और', '{{ref}} のその他の件', 'Outro assunto sobre {{ref}}', 'Jambo jingine kuhusu {{ref}}', 'Iba pang usapin sa {{ref}}', '{{ref}} hakkında başka bir konu', '{{ref}} پر کوئی اور بات', '{{ref}} 的其他问题'],
  title_other_plain: ['Something else', 'شي ثاني', 'Otro asunto', 'Autre sujet', 'कुछ और', 'その他', 'Outro assunto', 'Jambo jingine', 'Iba pa', 'Başka bir konu', 'کوئی اور بات', '其他问题'],

  // Emails to the merchant (company brand, their language)
  hi: ['Hi {{name}},', 'مرحبا {{name}}،', 'Hola, {{name}}:', 'Bonjour {{name}},', 'नमस्ते {{name}},', '{{name}} 様', 'Olá {{name}},', 'Habari {{name}},', 'Kumusta {{name}},', 'Merhaba {{name}},', 'السلام علیکم {{name}}،', '{{name}}，您好：'],
  intro_opened: [
    '{{author}} at {{company}} opened case {{number}} about {{title}}:',
    'تم فتح بلاغ رقم {{number}} بخصوص {{title}}. رسالة {{author}} من {{company}}:',
    '{{author}}, de {{company}}, abrió el caso {{number}} sobre {{title}}:',
    '{{author}} ({{company}}) a ouvert le dossier {{number}} concernant {{title}} :',
    '{{company}} से {{author}} ने {{title}} के बारे में केस {{number}} खोला:',
    '{{company}} の {{author}} が「{{title}}」について案件 {{number}} を作成しました：',
    '{{author}}, da {{company}}, abriu o caso {{number}} sobre {{title}}:',
    '{{author}} wa {{company}} amefungua kesi {{number}} kuhusu {{title}}:',
    'Binuksan ni {{author}} ng {{company}} ang kaso {{number}} tungkol sa {{title}}:',
    '{{company}} ekibinden {{author}}, {{title}} hakkında {{number}} numaralı vakayı açtı:',
    '{{company}} سے {{author}} نے {{title}} کے بارے میں کیس {{number}} کھولا:',
    '{{company}} 的 {{author}} 就「{{title}}」创建了案件 {{number}}：'],
  intro_reply: [
    '{{author}} at {{company}} replied on case {{number}} ({{title}}):',
    'رد جديد على البلاغ رقم {{number}} ({{title}}) من {{author}} في {{company}}:',
    '{{author}}, de {{company}}, respondió en el caso {{number}} ({{title}}):',
    '{{author}} ({{company}}) a répondu sur le dossier {{number}} ({{title}}) :',
    '{{company}} से {{author}} ने केस {{number}} ({{title}}) पर जवाब दिया:',
    '{{company}} の {{author}} が案件 {{number}}（{{title}}）に返信しました：',
    '{{author}}, da {{company}}, respondeu no caso {{number}} ({{title}}):',
    '{{author}} wa {{company}} amejibu kwenye kesi {{number}} ({{title}}):',
    'Sumagot si {{author}} ng {{company}} sa kaso {{number}} ({{title}}):',
    '{{company}} ekibinden {{author}}, {{number}} numaralı vakaya ({{title}}) yanıt verdi:',
    '{{company}} سے {{author}} نے کیس {{number}} ({{title}}) پر جواب دیا:',
    '{{company}} 的 {{author}} 回复了案件 {{number}}（{{title}}）：'],
  files_attached_one: ['1 file is attached.', 'فيه ملف واحد مرفق.', 'Se adjunta 1 archivo.', '1 fichier est joint.', '1 फ़ाइल संलग्न है।', 'ファイルが1件添付されています。', '1 arquivo está anexado.', 'Faili 1 imeambatishwa.', 'May 1 file na nakalakip.', '1 dosya ekte.', '1 فائل منسلک ہے۔', '附有 1 个文件。'],
  files_attached: ['{{count}} files are attached.', 'فيه {{count}} ملفات مرفقة.', 'Se adjuntan {{count}} archivos.', '{{count}} fichiers sont joints.', '{{count}} फ़ाइलें संलग्न हैं।', 'ファイルが{{count}}件添付されています。', '{{count}} arquivos estão anexados.', 'Faili {{count}} zimeambatishwa.', 'May {{count}} file na nakalakip.', '{{count}} dosya ekte.', '{{count}} فائلیں منسلک ہیں۔', '附有 {{count}} 个文件。'],
  files_too_big: [
    'These files were too big to email: {{names}}.',
    'هذي الملفات كبيرة وما قدرنا نرسلها بالإيميل: {{names}}.',
    'Estos archivos eran demasiado grandes para enviarlos por correo: {{names}}.',
    'Ces fichiers étaient trop lourds pour l’email : {{names}}.',
    'ये फ़ाइलें ईमेल के लिए बहुत बड़ी थीं: {{names}}।',
    '次のファイルはサイズが大きいためメールに添付できませんでした：{{names}}。',
    'Estes arquivos eram grandes demais para o email: {{names}}.',
    'Faili hizi zilikuwa kubwa mno kutumwa kwa barua pepe: {{names}}.',
    'Masyadong malaki ang mga file na ito para ipadala sa email: {{names}}.',
    'Bu dosyalar mail için çok büyüktü: {{names}}.',
    'یہ فائلیں ای میل کے لیے بہت بڑی تھیں: {{names}}۔',
    '以下文件过大，无法通过邮件发送：{{names}}。'],
  call_us: [
    'Questions? Call {{company}} on {{phone}}.',
    'عندك سؤال؟ كلّم {{company}} على {{phone}}.',
    '¿Preguntas? Llama a {{company}} al {{phone}}.',
    'Une question ? Appelez {{company}} au {{phone}}.',
    'कोई सवाल? {{company}} को {{phone}} पर कॉल करें।',
    'ご不明な点は {{company}}（{{phone}}）までお電話ください。',
    'Dúvidas? Ligue para a {{company}} no {{phone}}.',
    'Una swali? Piga simu kwa {{company}} kupitia {{phone}}.',
    'May tanong? Tawagan ang {{company}} sa {{phone}}.',
    'Sorunuz mu var? {{company}} ekibini {{phone}} numarasından arayın.',
    'کوئی سوال؟ {{company}} کو {{phone}} پر کال کریں۔',
    '如有疑问，请致电 {{company}}：{{phone}}。'],
  sent_by: ['Sent by {{company}}', 'مرسلة من {{company}}', 'Enviado por {{company}}', 'Envoyé par {{company}}', '{{company}} द्वारा भेजा गया', '送信元：{{company}}', 'Enviado por {{company}}', 'Imetumwa na {{company}}', 'Ipinadala ng {{company}}', 'Gönderen: {{company}}', '{{company}} کی طرف سے بھیجا گیا', '发送方：{{company}}'],
  team: ['Our team', 'فريقنا', 'Nuestro equipo', 'Notre équipe', 'हमारी टीम', '担当チーム', 'Nossa equipe', 'Timu yetu', 'Ang aming team', 'Ekibimiz', 'ہماری ٹیم', '我们的团队'],
  title_solved: ['Case {{number}} is solved', 'تم حل البلاغ رقم {{number}}', 'El caso {{number}} está resuelto', 'Le dossier {{number}} est résolu', 'केस {{number}} हल हो गया', '案件 {{number}} は解決しました', 'O caso {{number}} foi resolvido', 'Kesi {{number}} imetatuliwa', 'Naayos na ang kaso {{number}}', '{{number}} numaralı vaka çözüldü', 'کیس {{number}} حل ہو گیا', '案件 {{number}} 已解决'],
  title_closed: ['Case {{number}} is closed', 'تم إغلاق البلاغ رقم {{number}}', 'El caso {{number}} está cerrado', 'Le dossier {{number}} est clos', 'केस {{number}} बंद हो गया', '案件 {{number}} は終了しました', 'O caso {{number}} foi encerrado', 'Kesi {{number}} imefungwa', 'Sarado na ang kaso {{number}}', '{{number}} numaralı vaka kapatıldı', 'کیس {{number}} بند ہو گیا', '案件 {{number}} 已关闭'],
  out_record_cash: [
    'The cash for {{order}} is now recorded as collected: {{amount}}. It is paid to you in the payout after the driver hands it in.',
    'سجّلنا المبالغ المحصّلة للطلب {{order}}: {{amount}}. بتوصلك في التحويل اللي بعد تسليمها من السائق.',
    'El efectivo de {{order}} ya figura como cobrado: {{amount}}. Te lo pagamos en el pago siguiente a que el repartidor lo entregue.',
    'Les espèces de {{order}} sont maintenant enregistrées comme encaissées : {{amount}}. Elles vous sont versées au paiement qui suit leur remise par le livreur.',
    '{{order}} का नकद अब वसूला हुआ दर्ज है: {{amount}}। ड्राइवर के जमा करने के बाद वाले भुगतान में यह आपको मिलेगा।',
    '{{order}} の現金は回収済みとして記録されました：{{amount}}。ドライバーが入金した後のお支払いでお渡しします。',
    'O dinheiro de {{order}} agora consta como recebido: {{amount}}. Ele é pago a você no repasse seguinte à entrega do dinheiro pelo entregador.',
    'Pesa taslimu ya {{order}} sasa imerekodiwa kuwa imekusanywa: {{amount}}. Utalipwa kwenye malipo yanayofuata baada ya dereva kuikabidhi.',
    'Naitala na bilang nakolekta ang cash para sa {{order}}: {{amount}}. Babayaran ito sa iyo sa payout pagkatapos itong iabot ng driver.',
    '{{order}} için nakit artık tahsil edildi olarak kayıtlı: {{amount}}. Kurye teslim ettikten sonraki ödemede size ödenir.',
    '{{order}} کا کیش اب وصول شدہ درج ہے: {{amount}}۔ ڈرائیور کے جمع کرانے کے بعد والی ادائیگی میں یہ آپ کو ملے گا۔',
    '{{order}} 的现金已记录为已收取：{{amount}}。司机交款后的下一笔结算会支付给您。'],
  out_credit: [
    '{{amount}} goes into your next payout. Your statement shows it as case {{number}}.',
    'بنضيف {{amount}} لتحويلك الجاي. بتلقاه في كشف حسابك باسم بلاغ رقم {{number}}.',
    '{{amount}} se suma a tu próximo pago. Tu estado de cuenta lo muestra como caso {{number}}.',
    '{{amount}} est ajouté à votre prochain paiement. Votre relevé l’indique comme dossier {{number}}.',
    '{{amount}} आपके अगले भुगतान में जुड़ जाएगा। आपके स्टेटमेंट में यह केस {{number}} के रूप में दिखेगा।',
    '{{amount}} は次回のお支払いに含まれます。明細には案件 {{number}} として表示されます。',
    '{{amount}} entra no seu próximo repasse. Seu extrato mostra como caso {{number}}.',
    '{{amount}} itaongezwa kwenye malipo yako yajayo. Taarifa yako ya akaunti itaonyesha kama kesi {{number}}.',
    'Isasama ang {{amount}} sa susunod mong payout. Makikita ito sa statement mo bilang kaso {{number}}.',
    '{{amount}} bir sonraki ödemenize eklenir. Hesap ekstrenizde {{number}} numaralı vaka olarak görünür.',
    '{{amount}} آپ کی اگلی ادائیگی میں شامل ہو جائے گا۔ آپ کے اسٹیٹمنٹ میں یہ کیس {{number}} کے طور پر دکھے گا۔',
    '{{amount}} 将计入您的下一笔结算。您的对账单上会显示为案件 {{number}}。'],
  out_credit_note: [
    'We credited {{amount}} on invoice {{invoice}}.',
    'خصمنا {{amount}} من الفاتورة {{invoice}}.',
    'Abonamos {{amount}} en la factura {{invoice}}.',
    'Nous avons crédité {{amount}} sur la facture {{invoice}}.',
    'हमने इनवॉइस {{invoice}} पर {{amount}} का क्रेडिट दिया।',
    '請求書 {{invoice}} から {{amount}} を減額しました。',
    'Creditamos {{amount}} na fatura {{invoice}}.',
    'Tumepunguza {{amount}} kwenye ankara {{invoice}}.',
    'Ibinawas namin ang {{amount}} sa invoice {{invoice}}.',
    '{{invoice}} faturasından {{amount}} düştük.',
    'ہم نے انوائس {{invoice}} میں سے {{amount}} کم کر دیا۔',
    '我们已在发票 {{invoice}} 上抵减 {{amount}}。'],
  out_fixed_note: ['We fixed it: {{note}}', 'تم الحل: {{note}}', 'Lo solucionamos: {{note}}', 'C’est réglé : {{note}}', 'हमने इसे ठीक कर दिया: {{note}}', '対応しました：{{note}}', 'Resolvemos: {{note}}', 'Tumelishughulikia: {{note}}', 'Naayos na namin: {{note}}', 'Sorunu çözdük: {{note}}', 'ہم نے اسے ٹھیک کر دیا: {{note}}', '我们已处理：{{note}}'],
  out_fixed: ['We fixed it.', 'تم الحل.', 'Lo solucionamos.', 'C’est réglé.', 'हमने इसे ठीक कर दिया।', '対応しました。', 'Resolvemos.', 'Tumelishughulikia.', 'Naayos na namin.', 'Sorunu çözdük.', 'ہم نے اسے ٹھیک کر دیا۔', '我们已处理好。'],
  out_not_owed: [
    'We checked and nothing is owed: {{reason}}',
    'راجعنا الموضوع وما فيه مبالغ مستحقة: {{reason}}',
    'Lo revisamos y no se debe nada: {{reason}}',
    'Nous avons vérifié et rien n’est dû : {{reason}}',
    'हमने जाँच की और कोई रकम बकाया नहीं है: {{reason}}',
    '確認しましたが、お支払いする金額はありません：{{reason}}',
    'Verificamos e nada é devido: {{reason}}',
    'Tumekagua na hakuna kinachodaiwa: {{reason}}',
    'Sinuri namin at walang dapat bayaran: {{reason}}',
    'Kontrol ettik, ödenmesi gereken bir tutar yok: {{reason}}',
    'ہم نے چیک کیا اور کوئی رقم واجب نہیں: {{reason}}',
    '我们已核实，没有应付款项：{{reason}}'],
  // Send on WhatsApp (R27): the team sends it from their own phone
  share: ['Case {{number}}, {{title}}: {{text}}', 'بلاغ {{number}}، {{title}}: {{text}}', 'Caso {{number}}, {{title}}: {{text}}', 'Dossier {{number}}, {{title}} : {{text}}', 'केस {{number}}, {{title}}: {{text}}', '案件 {{number}}、{{title}}：{{text}}', 'Caso {{number}}, {{title}}: {{text}}', 'Kesi {{number}}, {{title}}: {{text}}', 'Kaso {{number}}, {{title}}: {{text}}', 'Vaka {{number}}, {{title}}: {{text}}', 'کیس {{number}}، {{title}}: {{text}}', '案件 {{number}}，{{title}}：{{text}}'],
};

const rowOf = (lang) => Math.max(0, SIGNUP_LANGS.indexOf(pickLang(lang) || 'en'));

/** The text for `key` in `lang` (English when the language is unknown; the key itself when the key is unknown), with
    {{name}} values filled in. Never throws. */
export function caseText(lang, key, vars = {}) {
  try {
    const row = S[key];
    if (!row) return String(key ?? '');
    const text = row[rowOf(lang)] || row[0];
    return text.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars?.[k] ?? ''));
  } catch {
    return String(key ?? '');
  }
}

/** A value inside a left to right isolate in Arabic and Urdu text (order numbers, amounts, days, phones) */
export function isolate(lang, value) {
  const v = String(value ?? '');
  return v && ISOLATED.has(pickLang(lang) || 'en') ? `${LRI}${v}${PDI}` : v;
}

/** A DATE ('YYYY-MM-DD') as a short day in `lang` ("5 Nov"): a day, not an instant, so it is read in UTC */
function dayText(lang, day) {
  const code = pickLang(lang) || 'en';
  const ms = Date.parse(`${String(day).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return String(day ?? '');
  const locale = code === 'en' ? 'en-GB' : code === 'tl' ? 'fil' : code;
  try {
    return new Intl.DateTimeFormat(`${locale}-u-nu-latn`, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(ms));
  } catch {
    return String(day).slice(0, 10);
  }
}

/**
 * A case's title in `lang` (R7): "Missing cash on TRS-4688", "Late pickup on 5 Nov", "Damaged parcel TRS-4601", "Lost
 * parcel TRS-4601", "Wrong price on {ref}" or "Wrong price", "Something else on {ref}" or "Something else". ref = the
 * order number, else the reference (about). c = { kind, order_number, happened_on, about }. tz is accepted for callers
 * that pass the company zone; happened_on is a DATE, so it is shown in UTC. Never throws.
 */
export function caseTitle(lang, c, tz = 'UTC') { // eslint-disable-line no-unused-vars
  try {
    const kind = c?.kind;
    const order = c?.order_number ? isolate(lang, c.order_number) : '';
    const ref = order || (c?.about ? isolate(lang, String(c.about)) : '');
    switch (kind) {
      case 'missing_cash': return caseText(lang, 'title_missing_cash', { order });
      case 'damaged': return caseText(lang, 'title_damaged', { order });
      case 'lost': return caseText(lang, 'title_lost', { order });
      case 'late_pickup':
        return c?.happened_on
          ? caseText(lang, 'title_late_pickup', { day: isolate(lang, dayText(lang, c.happened_on)) })
          : caseText(lang, 'title_late_pickup_plain');
      case 'wrong_price': return ref ? caseText(lang, 'title_wrong_price', { ref }) : caseText(lang, 'title_wrong_price_plain');
      default: return ref ? caseText(lang, 'title_other', { ref }) : caseText(lang, 'title_other_plain');
    }
  } catch {
    return String(c?.order_number || c?.about || '');
  }
}

export const CASE_STRING_KEYS = Object.keys(S);
export const CASE_STRINGS = S;
