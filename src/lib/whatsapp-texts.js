/**
 * whatsapp-texts.js — Traseallo's ready text for every WhatsApp message in our 12 dashboard languages
 * (release T). A company starts from this text and may change it (lib/whatsapp-messages.js). Fields are
 * written {customer_name}; they become Meta's numbered variables when a version is sent for review.
 *
 * Meta's rules kept by every text here: a field never starts or ends the text and never sits right next
 * to another field; no links; an order update, never an offer (so Meta keeps it a Utility message).
 * English and Arabic of the first five messages are word for word the texts approved since Oct 2026
 * (lib/whatsapp.js TEXT), so version 1 in those languages is "Traseallo text".
 */

/** The fields a company can put in a message, in the order the editor lists them */
export const FIELDS = ['customer_name', 'order_number', 'company_name', 'merchant_name', 'delivery_day', 'delivery_address', 'cash_to_collect', 'driver_name'];

/** Sample values Meta needs to review a message (per language where it matters) */
export function sampleValue(field, lang = 'en') {
  const ar = String(lang).startsWith('ar') || lang === 'ur';
  switch (field) {
    case 'customer_name': return ar ? 'مريم' : 'Mariam';
    case 'order_number': return 'TRS-4821';
    case 'company_name': return ar ? 'سويفت كورير' : 'Swift Courier';
    case 'merchant_name': return ar ? 'متجر ليلى' : 'Layla Boutique';
    case 'delivery_day': return ar ? 'الثلاثاء 3 نوفمبر' : 'Tuesday 3 November';
    case 'delivery_address': return ar ? 'برج الخليج، الطابق 4، شقة 12' : 'Gulf Tower, floor 4, flat 12';
    case 'cash_to_collect': return '150.00';
    case 'driver_name': return ar ? 'يوسف' : 'Yousef';
    default: return 'x';
  }
}

/** Every message: when it goes out, and whether it is sent on a status change (auto) */
export const MESSAGES = [
  { event: 'order_received', auto: true },
  { event: 'on_the_way', auto: true },
  { event: 'delivered', auto: true },
  { event: 'not_delivered', auto: true },
  { event: 'delivery_date', auto: false },
  { event: 'follow_up', auto: false },
];
export const MESSAGE_EVENTS = MESSAGES.map((m) => m.event);

const BODY = {
  order_received: {
    en: 'Hello {customer_name}, your order {order_number} from {company_name} has been received. We will let you know when it is on its way.',
    ar: 'مرحبًا {customer_name}، تم استلام طلبك {order_number} من {company_name}. سنُعلمك عندما يكون في الطريق إليك.',
    es: 'Hola {customer_name}, recibimos tu pedido {order_number} de {company_name}. Te avisaremos cuando esté en camino.',
    fr: 'Bonjour {customer_name}, votre commande {order_number} de {company_name} a bien été reçue. Nous vous préviendrons dès qu’elle sera en route.',
    hi: 'नमस्ते {customer_name}, {company_name} से आपका ऑर्डर {order_number} मिल गया है। जब यह रास्ते में होगा, हम आपको बताएंगे।',
    ja: 'こんにちは、{customer_name}様。{company_name}のご注文{order_number}を承りました。配送が始まりましたらお知らせします。',
    pt_BR: 'Olá {customer_name}, recebemos seu pedido {order_number} de {company_name}. Avisaremos quando ele estiver a caminho.',
    sw: 'Habari {customer_name}, oda yako {order_number} kutoka {company_name} imepokelewa. Tutakujulisha ikiwa njiani.',
    fil: 'Hello {customer_name}, natanggap na namin ang order mo na {order_number} mula sa {company_name}. Sasabihan ka namin kapag papunta na ito.',
    tr: 'Merhaba {customer_name}, {company_name} siparişiniz {order_number} alındı. Yola çıktığında size haber vereceğiz.',
    ur: 'السلام علیکم {customer_name}، {company_name} سے آپ کا آرڈر {order_number} موصول ہو گیا ہے۔ جب یہ راستے میں ہوگا ہم آپ کو بتائیں گے۔',
    zh_CN: '您好，{customer_name}，我们已收到您在{company_name}的订单{order_number}。订单出发配送时我们会通知您。',
  },
  on_the_way: {
    en: 'Hello {customer_name}, your order {order_number} from {company_name} is on its way to you. Tap the button below to follow it live.',
    ar: 'مرحبًا {customer_name}، طلبك {order_number} من {company_name} في الطريق إليك. اضغط الزر أدناه لمتابعته مباشرة.',
    es: 'Hola {customer_name}, tu pedido {order_number} de {company_name} va en camino. Toca el botón de abajo para seguirlo en vivo.',
    fr: 'Bonjour {customer_name}, votre commande {order_number} de {company_name} est en route. Touchez le bouton ci-dessous pour la suivre en direct.',
    hi: 'नमस्ते {customer_name}, {company_name} से आपका ऑर्डर {order_number} आपके पास आ रहा है। लाइव ट्रैक करने के लिए नीचे बटन दबाएं।',
    ja: 'こんにちは、{customer_name}様。{company_name}のご注文{order_number}は配送中です。下のボタンからリアルタイムで確認できます。',
    pt_BR: 'Olá {customer_name}, seu pedido {order_number} de {company_name} está a caminho. Toque no botão abaixo para acompanhar ao vivo.',
    sw: 'Habari {customer_name}, oda yako {order_number} kutoka {company_name} iko njiani kukujia. Bonyeza kitufe hapa chini kuifuatilia moja kwa moja.',
    fil: 'Hello {customer_name}, papunta na sa iyo ang order mo na {order_number} mula sa {company_name}. I-tap ang button sa ibaba para masundan ito nang live.',
    tr: 'Merhaba {customer_name}, {company_name} siparişiniz {order_number} yola çıktı. Canlı takip etmek için aşağıdaki düğmeye dokunun.',
    ur: 'السلام علیکم {customer_name}، {company_name} سے آپ کا آرڈر {order_number} آپ کی طرف روانہ ہو چکا ہے۔ لائیو دیکھنے کے لیے نیچے دیا گیا بٹن دبائیں۔',
    zh_CN: '您好，{customer_name}，您在{company_name}的订单{order_number}正在配送途中。点击下方按钮实时跟踪。',
  },
  delivered: {
    en: 'Hello {customer_name}, your order {order_number} from {company_name} has been delivered. Thank you!',
    ar: 'مرحبًا {customer_name}، تم تسليم طلبك {order_number} من {company_name}. شكرًا لك!',
    es: 'Hola {customer_name}, tu pedido {order_number} de {company_name} fue entregado. ¡Gracias!',
    fr: 'Bonjour {customer_name}, votre commande {order_number} de {company_name} a été livrée. Merci !',
    hi: 'नमस्ते {customer_name}, {company_name} से आपका ऑर्डर {order_number} डिलीवर हो गया है। धन्यवाद!',
    ja: 'こんにちは、{customer_name}様。{company_name}のご注文{order_number}をお届けしました。ありがとうございました。',
    pt_BR: 'Olá {customer_name}, seu pedido {order_number} de {company_name} foi entregue. Obrigado!',
    sw: 'Habari {customer_name}, oda yako {order_number} kutoka {company_name} imefikishwa. Asante!',
    fil: 'Hello {customer_name}, naihatid na ang order mo na {order_number} mula sa {company_name}. Salamat!',
    tr: 'Merhaba {customer_name}, {company_name} siparişiniz {order_number} teslim edildi. Teşekkürler!',
    ur: 'السلام علیکم {customer_name}، {company_name} سے آپ کا آرڈر {order_number} پہنچا دیا گیا ہے۔ شکریہ!',
    zh_CN: '您好，{customer_name}，您在{company_name}的订单{order_number}已送达。谢谢！',
  },
  not_delivered: {
    en: 'Hello {customer_name}, we could not deliver your order {order_number} from {company_name} today. We will contact you to arrange a new delivery time.',
    ar: 'مرحبًا {customer_name}، لم نتمكن من تسليم طلبك {order_number} من {company_name} اليوم. سنتواصل معك لترتيب موعد توصيل جديد.',
    es: 'Hola {customer_name}, hoy no pudimos entregar tu pedido {order_number} de {company_name}. Te contactaremos para acordar una nueva hora de entrega.',
    fr: 'Bonjour {customer_name}, nous n’avons pas pu livrer votre commande {order_number} de {company_name} aujourd’hui. Nous vous contacterons pour fixer un nouveau créneau.',
    hi: 'नमस्ते {customer_name}, हम आज {company_name} से आपका ऑर्डर {order_number} डिलीवर नहीं कर सके। नया समय तय करने के लिए हम आपसे संपर्क करेंगे।',
    ja: 'こんにちは、{customer_name}様。本日、{company_name}のご注文{order_number}をお届けできませんでした。新しい配送日時のご相談のため、こちらからご連絡します。',
    pt_BR: 'Olá {customer_name}, não conseguimos entregar seu pedido {order_number} de {company_name} hoje. Vamos entrar em contato para combinar um novo horário de entrega.',
    sw: 'Habari {customer_name}, hatukuweza kufikisha oda yako {order_number} kutoka {company_name} leo. Tutawasiliana nawe kupanga muda mpya wa kufikisha.',
    fil: 'Hello {customer_name}, hindi namin naihatid ngayon ang order mo na {order_number} mula sa {company_name}. Makikipag-ugnayan kami para sa bagong oras ng delivery.',
    tr: 'Merhaba {customer_name}, {company_name} siparişiniz {order_number} bugün teslim edilemedi. Yeni bir teslimat zamanı için sizinle iletişime geçeceğiz.',
    ur: 'السلام علیکم {customer_name}، ہم آج {company_name} سے آپ کا آرڈر {order_number} نہیں پہنچا سکے۔ نیا وقت طے کرنے کے لیے ہم آپ سے رابطہ کریں گے۔',
    zh_CN: '您好，{customer_name}，今天我们未能送达您在{company_name}的订单{order_number}。我们会联系您安排新的送货时间。',
  },
  delivery_date: {
    en: 'Hello {customer_name}, your order {order_number} from {merchant_name} will be delivered on {delivery_day}. Tap the button below to follow it.',
    ar: 'مرحبًا {customer_name}، سيتم توصيل طلبك {order_number} من {merchant_name} يوم {delivery_day}. اضغط الزر أدناه لمتابعته.',
    es: 'Hola {customer_name}, tu pedido {order_number} de {merchant_name} se entregará el {delivery_day}. Toca el botón de abajo para seguirlo.',
    fr: 'Bonjour {customer_name}, votre commande {order_number} de {merchant_name} sera livrée le {delivery_day}. Touchez le bouton ci-dessous pour la suivre.',
    hi: 'नमस्ते {customer_name}, {merchant_name} से आपके ऑर्डर {order_number} की डिलीवरी {delivery_day} को होगी। ट्रैक करने के लिए नीचे बटन दबाएं।',
    ja: 'こんにちは、{customer_name}様。{merchant_name}のご注文{order_number}は{delivery_day}にお届け予定です。下のボタンから確認できます。',
    pt_BR: 'Olá {customer_name}, seu pedido {order_number} de {merchant_name} será entregue em {delivery_day}. Toque no botão abaixo para acompanhar.',
    sw: 'Habari {customer_name}, oda yako {order_number} kutoka {merchant_name} itafikishwa {delivery_day}. Bonyeza kitufe hapa chini kuifuatilia.',
    fil: 'Hello {customer_name}, ang order mo na {order_number} mula sa {merchant_name} ay ihahatid sa {delivery_day}. I-tap ang button sa ibaba para masundan ito.',
    tr: 'Merhaba {customer_name}, {merchant_name} siparişiniz {order_number}, {delivery_day} tarihinde teslim edilecek. Takip etmek için aşağıdaki düğmeye dokunun.',
    ur: 'السلام علیکم {customer_name}، {merchant_name} سے آپ کے آرڈر {order_number} کی ڈیلیوری {delivery_day} کو ہوگی۔ دیکھنے کے لیے نیچے دیا گیا بٹن دبائیں۔',
    zh_CN: '您好，{customer_name}，您在{merchant_name}的订单{order_number}将于{delivery_day}送达。点击下方按钮跟踪订单。',
  },
  follow_up: {
    en: 'Hello {customer_name}, we have a reply to your message about order {order_number} from {company_name}. Tap the button below to see it.',
    ar: 'مرحبًا {customer_name}، عندنا رد على رسالتك بخصوص طلبك {order_number} من {company_name}. اضغط الزر تحت عشان تشوفه.',
    es: 'Hola {customer_name}, tenemos una respuesta a tu mensaje sobre el pedido {order_number} de {company_name}. Toca el botón de abajo para verla.',
    fr: 'Bonjour {customer_name}, nous avons une réponse à votre message sur la commande {order_number} de {company_name}. Touchez le bouton ci-dessous pour la voir.',
    hi: 'नमस्ते {customer_name}, {company_name} से आपके ऑर्डर {order_number} के बारे में आपके संदेश का जवाब आ गया है। देखने के लिए नीचे बटन दबाएं।',
    ja: 'こんにちは、{customer_name}様。{company_name}のご注文{order_number}に関するメッセージへの返信があります。下のボタンを押してご確認ください。',
    pt_BR: 'Olá {customer_name}, temos uma resposta para sua mensagem sobre o pedido {order_number} de {company_name}. Toque no botão abaixo para ver.',
    sw: 'Habari {customer_name}, tuna jibu la ujumbe wako kuhusu oda {order_number} kutoka {company_name}. Bonyeza kitufe hapa chini kuliona.',
    fil: 'Hello {customer_name}, may sagot na kami sa mensahe mo tungkol sa order {order_number} mula sa {company_name}. I-tap ang button sa ibaba para makita ito.',
    tr: 'Merhaba {customer_name}, {company_name} siparişiniz {order_number} hakkındaki mesajınıza yanıtımız var. Görmek için aşağıdaki düğmeye dokunun.',
    ur: 'السلام علیکم {customer_name}، {company_name} سے آپ کے آرڈر {order_number} کے بارے میں آپ کے پیغام کا جواب آ گیا ہے۔ دیکھنے کے لیے نیچے دیا گیا بٹن دبائیں۔',
    zh_CN: '您好，{customer_name}，关于您在{company_name}的订单{order_number}，我们已回复您的消息。点击下方按钮查看。',
  },
};

/** Button text by kind and language (WhatsApp allows 25 characters) */
export const BUTTON_TEXT = {
  track: { en: 'Track your order', ar: 'تتبع طلبك', es: 'Sigue tu pedido', fr: 'Suivre ma commande', hi: 'ऑर्डर ट्रैक करें', ja: '注文を追跡', pt_BR: 'Acompanhar pedido', sw: 'Fuatilia oda', fil: 'I-track ang order', tr: 'Siparişi takip et', ur: 'آرڈر ٹریک کریں', zh_CN: '跟踪订单' },
  talk: { en: 'Talk to us', ar: 'كلمونا', es: 'Habla con nosotros', fr: 'Nous écrire', hi: 'हमसे बात करें', ja: '問い合わせる', pt_BR: 'Fale conosco', sw: 'Ongea nasi', fil: 'Kausapin kami', tr: 'Bize yazın', ur: 'ہم سے بات کریں', zh_CN: '联系我们' },
  call: { en: 'Call us', ar: 'اتصل بنا', es: 'Llámanos', fr: 'Nous appeler', hi: 'हमें कॉल करें', ja: '電話する', pt_BR: 'Ligar para nós', sw: 'Tupigie', fil: 'Tawagan kami', tr: 'Bizi arayın', ur: 'ہمیں کال کریں', zh_CN: '给我们打电话' },
  show_reply: { en: 'Show reply', ar: 'اعرض الرد', es: 'Ver respuesta', fr: 'Voir la réponse', hi: 'जवाब देखें', ja: '返信を見る', pt_BR: 'Ver resposta', sw: 'Ona jibu', fil: 'Tingnan ang sagot', tr: 'Yanıtı gör', ur: 'جواب دیکھیں', zh_CN: '查看回复' },
};

const TRACK_EVENTS = ['order_received', 'on_the_way', 'not_delivered', 'delivery_date'];

/** Our ready message for an event in a ready language (lib/whatsapp-langs.js readyBase), or null */
export function readyContent(event, lang) {
  const body = BODY[event]?.[lang];
  if (!body) return null;
  const buttons = [];
  if (TRACK_EVENTS.includes(event)) buttons.push({ kind: 'track', text: BUTTON_TEXT.track[lang] });
  if (event === 'follow_up') buttons.push({ kind: 'show_reply', text: BUTTON_TEXT.show_reply[lang] });
  return { header: { type: 'none', text: '' }, body, footer: '', buttons };
}

/** Button text for a kind in a language, English when we have none */
export const buttonText = (kind, lang) => BUTTON_TEXT[kind]?.[lang] || BUTTON_TEXT[kind]?.en || '';
