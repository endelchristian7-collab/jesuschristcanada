'use strict';

/**
 * JESUS Search + guided assistant (Endel, 2026-12-16).
 *
 * Search rule (Endel, 2026-12-19): search can encounter anything
 * like Google; ONLY sexual/explicit, political and violent content
 * is blocked (SEARCH_BLOCKLIST below, EN/FR/ES/PT). The assistant /
 * Faith Chat answers stay focused on Jesus and faith, and discovery
 * sharing keeps its stricter Christian rule. A blocked search query
 * gets a gentle refusal; blocked results are filtered out.
 *
 * The assistant is an honest *guided* assistant: intent detection
 * (EN/FR/ES/PT) + curated KJV verses (public domain) + lawful
 * finding (trusted YouTube channel RSS, the books catalog, platform
 * discovery posts, curated Spotify seeds). It is NOT ChatGPT and
 * does not claim to be. If an AI key is configured later
 * (ASSISTANT_AI_API_KEY), `maybeAiAnswer` is the single place to
 * wire a model call; until then the guided answer always runs and
 * network failures degrade gracefully to verse + encouragement.
 * Instagram/Facebook/TikTok are never scraped (no open search API).
 */

const discovery = require('./discovery');
const books = require('./books');

const LANGUAGES = ['en', 'fr', 'es', 'pt'];

const STOPWORDS = new Set([
  // EN
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where',
  'how', 'why', 'can', 'you', 'your', 'are', 'was', 'have', 'has',
  'please', 'show', 'find', 'give', 'tell', 'about', 'from', 'into',
  'jesus', 'christ', 'god', 'lord', 'bible', 'verse', 'verses',
  // FR
  'les', 'des', 'une', 'pour', 'avec', 'que', 'qui', 'dans', 'sur',
  'est', 'sont', 'je', 'tu', 'nous', 'vous', 'mon', 'ma', 'mes',
  'dieu', 'seigneur', 'priere',
  // ES
  'los', 'las', 'una', 'para', 'con', 'que', 'donde', 'como', 'por',
  'dios', 'senor',
  // PT
  'os', 'as', 'uma', 'para', 'com', 'que', 'onde', 'como', 'por',
  'deus', 'senhor',
]);

function queryTerms(text) {
  const words = discovery
    .normalize(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  const meaningful = words.filter((w) => !STOPWORDS.has(w));
  return [...new Set(meaningful.length ? meaningful : words)];
}

// Score a haystack against terms/phrases: title hits weigh most.
function scoreMatch(title, body, terms) {
  const t = discovery.normalize(title || '');
  const b = discovery.normalize(body || '');
  let score = 0;
  for (const term of terms) {
    if (discovery.matchesKeyword(t, term)) score += term.includes(' ') ? 4 : 3;
    else if (discovery.matchesKeyword(b, term)) score += term.includes(' ') ? 2 : 1;
  }
  return score;
}

function isBlockedText(...parts) {
  return discovery.isBlockedContent({ title: parts.filter(Boolean).join(' ') });
}

// Search-only blocklist: exactly the three categories Endel named
// (2026-12-19) — sexual/explicit, political, violent. General good
// content (science, cooking, history, technology, weather...) is
// allowed in search even though discovery sharing stays Christian.
const SEARCH_BLOCKLIST = [
  // Sexual / explicit
  'explicit', 'nsfw', 'sexual', 'sex', 'porn', 'pornography',
  'pornographic', 'erotic', 'erotica', 'nudity', 'nude', 'naked',
  'sensual', 'seductive', 'seduction', 'adult film', 'adult movie',
  'adult content', 'onlyfans', 'hookup', 'dating app', 'striptease',
  'stripper', 'lingerie', 'sexy', 'lustful',
  'sexuel', 'sexuelle', 'pornographie', 'pornographique', 'erotique',
  'nudite', 'sensuel', 'sensuelle', 'seducteur', 'seductrice',
  'contenu adulte', 'film adulte',
  'pornografia', 'pornografico', 'erotico', 'desnudez', 'desnudo',
  'desnuda', 'seductor', 'seductora', 'seduccion', 'contenido adulto',
  'pelicula adulta', 'nudez', 'sedutor', 'sedutora', 'seducao',
  'conteudo adulto', 'filme adulto',
  // Political
  'political', 'politics', 'election', 'elections', 'president',
  'government', 'protest', 'campaign rally', 'trump', 'biden',
  'politique', 'president', 'gouvernement', 'manifestation',
  'politica', 'elecciones', 'presidente', 'gobierno', 'protesta',
  'eleicao', 'eleicoes', 'governo', 'protesto',
  // Violent
  'holocaust', 'antisemitism', 'antisemitic', 'genocide', 'war',
  'warfare', 'violence', 'violent', 'murder', 'killing', 'terrorism',
  'terrorist', 'terror attack', 'hate', 'hatred', 'racism', 'racist',
  'bombing', 'massacre', 'torture', 'shooting', 'shooter', 'gun',
  'guns', 'weapon', 'weapons', 'crime', 'criminal', 'abuse',
  'guerre', 'meurtre', 'terrorisme', 'terroriste', 'haine',
  'racisme', 'raciste', 'arme', 'armes', 'abus', 'attentat',
  'fusillade', 'antisemitisme',
  'guerra', 'violencia', 'asesinato', 'terrorismo', 'terrorista',
  'odio', 'racismo', 'racista', 'arma', 'armas', 'crimen', 'abuso',
  'atentado', 'tiroteo', 'genocidio', 'antisemitismo', 'holocausto',
  'assassinato', 'antissemitismo',
];

function isSearchBlockedText(...parts) {
  const haystack = discovery.normalize(parts.filter(Boolean).join(' '));
  return SEARCH_BLOCKLIST.some((word) => discovery.matchesKeyword(haystack, word));
}

// ------------------------------------------------------------------
// Intents: keywords EN/FR/ES/PT (accent-insensitive matching),
// curated KJV verses, encouragement in the four platform languages.
// ------------------------------------------------------------------

const INTENTS = {
  comfort: {
    label: { en: 'comfort', fr: 'le réconfort', es: 'el consuelo', pt: 'o consolo' },
    keywords: [
      'comfort', 'sad', 'sadness', 'grief', 'grieving', 'lonely', 'loneliness',
      'anxious', 'anxiety', 'afraid', 'fear', 'troubled', 'hurting', 'crying',
      'reconfort', 'triste', 'tristesse', 'deuil', 'solitude', 'anxiete', 'peur',
      'consuelo', 'tristeza', 'duelo', 'soledad', 'ansiedad', 'miedo',
      'consolo', 'luto', 'solidao', 'ansiedade', 'medo',
    ],
    verses: [
      { reference: 'Isaiah 41:10', text: 'Fear thou not; for I am with thee: be not dismayed; for I am thy God: I will strengthen thee; yea, I will help thee; yea, I will uphold thee with the right hand of my righteousness.' },
      { reference: 'Psalm 46:1', text: 'God is our refuge and strength, a very present help in trouble.' },
    ],
    encouragement: {
      en: 'You are not alone. Jesus is near to you in this moment, and His love holds you even when your heart feels heavy.',
      fr: 'Vous n’êtes pas seul. Jésus est près de vous en ce moment, et Son amour vous porte même quand votre cœur est lourd.',
      es: 'No estás solo. Jesús está cerca de ti en este momento, y Su amor te sostiene aun cuando tu corazón se siente pesado.',
      pt: 'Você não está sozinho. Jesus está perto de você neste momento, e o amor dEle sustenta você mesmo quando o coração está pesado.',
    },
  },
  healing: {
    label: { en: 'healing', fr: 'la guérison', es: 'la sanidad', pt: 'a cura' },
    keywords: [
      'healing', 'heal', 'sick', 'sickness', 'illness', 'disease', 'hospital', 'recovery',
      'guerison', 'guerir', 'malade', 'maladie',
      'sanidad', 'sanar', 'enfermo', 'enfermedad',
      'cura', 'curar', 'doente', 'doenca',
    ],
    verses: [
      { reference: 'Jeremiah 17:14', text: 'Heal me, O LORD, and I shall be healed; save me, and I shall be saved: for thou art my praise.' },
      { reference: 'Psalm 103:2-3', text: 'Bless the LORD, O my soul, and forget not all his benefits: Who forgiveth all thine iniquities; who healeth all thy diseases;' },
    ],
    encouragement: {
      en: 'Jesus is the Healer, full of compassion. Bring your need to Him with faith — He hears you and He cares for you.',
      fr: 'Jésus est le Guérisseur, plein de compassion. Apportez-Lui votre besoin avec foi — Il vous entend et Il prend soin de vous.',
      es: 'Jesús es el Sanador, lleno de compasión. Trae tu necesidad a Él con fe: Él te escucha y cuida de ti.',
      pt: 'Jesus é o Curador, cheio de compaixão. Leve a sua necessidade a Ele com fé — Ele ouve você e cuida de você.',
    },
  },
  strength: {
    label: { en: 'strength', fr: 'la force', es: 'la fuerza', pt: 'a força' },
    keywords: [
      'strength', 'strong', 'weak', 'weakness', 'tired', 'weary', 'endurance', 'exhausted',
      'force', 'fort', 'faible', 'fatigue',
      'fuerza', 'fuerte', 'debil', 'cansado',
      'forca', 'forte', 'fraco',
    ],
    verses: [
      { reference: 'Philippians 4:13', text: 'I can do all things through Christ which strengtheneth me.' },
      { reference: 'Isaiah 40:31', text: 'But they that wait upon the LORD shall renew their strength; they shall mount up with wings as eagles; they shall run, and not be weary; and they shall walk, and not faint.' },
    ],
    encouragement: {
      en: 'Your strength does not have to come from yourself. Christ strengthens you, one step and one day at a time.',
      fr: 'Votre force ne doit pas venir de vous-même. Christ vous fortifie, un pas et un jour à la fois.',
      es: 'Tu fuerza no tiene que venir de ti mismo. Cristo te fortalece, un paso y un día a la vez.',
      pt: 'A sua força não precisa vir de você mesmo. Cristo fortalece você, um passo e um dia de cada vez.',
    },
  },
  prayer: {
    label: { en: 'prayer', fr: 'la prière', es: 'la oración', pt: 'a oração' },
    keywords: [
      'prayer', 'pray', 'praying', 'intercession', 'intercede',
      'priere', 'prier', 'intercession',
      'oracion', 'orar', 'intercesion',
      'oracao', 'intercessao',
    ],
    verses: [
      { reference: 'Philippians 4:6', text: 'Be careful for nothing; but in every thing by prayer and supplication with thanksgiving let your requests be made known unto God.' },
      { reference: 'Psalm 145:18', text: 'The LORD is nigh unto all them that call upon him, to all that call upon him in truth.' },
    ],
    encouragement: {
      en: 'God loves to hear your voice. Come to Jesus just as you are, and speak to Him from your heart.',
      fr: 'Dieu aime entendre votre voix. Venez à Jésus tel que vous êtes, et parlez-Lui du fond du cœur.',
      es: 'A Dios le encanta escuchar tu voz. Ven a Jesús tal como eres y háblale desde tu corazón.',
      pt: 'Deus ama ouvir a sua voz. Venha a Jesus como você está e fale com Ele de todo o coração.',
    },
  },
  worship: {
    label: { en: 'worship', fr: 'la louange', es: 'la alabanza', pt: 'o louvor' },
    keywords: [
      'worship', 'praise', 'song', 'songs', 'music', 'hymn', 'singing',
      'louange', 'adoration', 'chant', 'cantique',
      'alabanza', 'adoracion', 'cancion', 'himno',
      'louvor', 'adoracao', 'cancao', 'hino',
    ],
    verses: [
      { reference: 'Psalm 95:6', text: 'O come, let us worship and bow down: let us kneel before the LORD our maker.' },
      { reference: 'Psalm 100:2', text: 'Serve the LORD with gladness: come before his presence with singing.' },
    ],
    encouragement: {
      en: 'Worship lifts our eyes to Jesus and fills the heart with joy. Let praise rise today — He is worthy.',
      fr: 'La louange élève nos yeux vers Jésus et remplit le cœur de joie. Que la louange monte aujourd’hui — Il en est digne.',
      es: 'La alabanza eleva nuestros ojos a Jesús y llena el corazón de gozo. Que suba la alabanza hoy: Él es digno.',
      pt: 'O louvor levanta os nossos olhos para Jesus e enche o coração de alegria. Que o louvor suba hoje — Ele é digno.',
    },
  },
  encouragement: {
    label: { en: 'encouragement', fr: 'l’encouragement', es: 'el ánimo', pt: 'o ânimo' },
    keywords: [
      'encouragement', 'encourage', 'discouraged', 'uplift', 'give up', 'motivation',
      'encouragement', 'decourage', 'exhortation',
      'animo', 'desanimado', 'aliento',
      'animo', 'desanimado', 'encorajamento',
    ],
    verses: [
      { reference: 'Joshua 1:9', text: 'Have not I commanded thee? Be strong and of a good courage; be not afraid, neither be thou dismayed: for the LORD thy God is with thee whithersoever thou goest.' },
      { reference: 'Galatians 6:9', text: 'And let us not be weary in well doing: for in due season we shall reap, if we faint not.' },
    ],
    encouragement: {
      en: 'Do not give up. God is with you, and what He began in you, He will carry through in His perfect time.',
      fr: 'N’abandonnez pas. Dieu est avec vous, et ce qu’Il a commencé en vous, Il l’accomplira en Son temps parfait.',
      es: 'No te rindas. Dios está contigo, y lo que Él comenzó en ti, lo completará en Su tiempo perfecto.',
      pt: 'Não desista. Deus está com você, e o que Ele começou em você, Ele completará no tempo perfeito dEle.',
    },
  },
  prophetic: {
    label: { en: 'a prophetic word', fr: 'une parole prophétique', es: 'una palabra profética', pt: 'uma palavra profética' },
    keywords: [
      'prophetic', 'prophecy', 'prophet', 'word of the lord',
      'prophetique', 'prophetie', 'prophete', 'parole du seigneur',
      'profetico', 'profecia', 'profeta', 'palabra del senor',
      'profetico', 'profecia', 'profeta', 'palavra do senhor',
    ],
    verses: [
      { reference: 'Jeremiah 29:11', text: 'For I know the thoughts that I think toward you, saith the LORD, thoughts of peace, and not of evil, to give you an expected end.' },
      { reference: 'Amos 3:7', text: 'Surely the Lord GOD will do nothing, but he revealeth his secret unto his servants the prophets.' },
    ],
    encouragement: {
      en: 'God still speaks to His people, and His word brings peace, hope and life. Receive His promise with faith today.',
      fr: 'Dieu parle encore à Son peuple, et Sa parole apporte paix, espérance et vie. Recevez Sa promesse avec foi aujourd’hui.',
      es: 'Dios todavía habla a Su pueblo, y Su palabra trae paz, esperanza y vida. Recibe Su promesa con fe hoy.',
      pt: 'Deus ainda fala ao Seu povo, e a palavra dEle traz paz, esperança e vida. Receba a promessa dEle com fé hoje.',
    },
  },
  faith: {
    label: { en: 'faith', fr: 'la foi', es: 'la fe', pt: 'a fé' },
    keywords: [
      'faith', 'believe', 'believing', 'trust',
      'foi', 'croire', 'confiance',
      'fe', 'creer', 'confianza',
      'fe', 'crer', 'confianca',
    ],
    verses: [
      { reference: 'Hebrews 11:1', text: 'Now faith is the substance of things hoped for, the evidence of things not seen.' },
      { reference: 'Mark 11:24', text: 'Therefore I say unto you, What things soever ye desire, when ye pray, believe that ye receive them, and ye shall have them.' },
    ],
    encouragement: {
      en: 'Faith looks to Jesus, the Author and Finisher of our faith. Keep trusting Him — He never fails.',
      fr: 'La foi regarde à Jésus, l’Auteur et le Consommateur de notre foi. Continuez à Lui faire confiance — Il ne faillit jamais.',
      es: 'La fe mira a Jesús, el Autor y Consumador de nuestra fe. Sigue confiando en Él: Él nunca falla.',
      pt: 'A fé olha para Jesus, o Autor e Consumador da nossa fé. Continue confiando nEle — Ele nunca falha.',
    },
  },
  family: {
    label: { en: 'family', fr: 'la famille', es: 'la familia', pt: 'a família' },
    keywords: [
      'family', 'children', 'child', 'husband', 'wife', 'marriage', 'parents', 'mother', 'father',
      'famille', 'enfants', 'enfant', 'mariage', 'mere', 'pere',
      'familia', 'hijos', 'hijo', 'matrimonio', 'madre', 'padre',
      'familia', 'filhos', 'filho', 'casamento', 'mae', 'pai',
    ],
    verses: [
      { reference: 'Psalm 127:1', text: 'Except the LORD build the house, they labour in vain that build it: except the LORD keep the city, the watchman waketh but in vain.' },
      { reference: 'Joshua 24:15', text: '…but as for me and my house, we will serve the LORD.' },
    ],
    encouragement: {
      en: 'God loves your family and He is building your home with His love. Keep Jesus at the centre, and peace will dwell there.',
      fr: 'Dieu aime votre famille et Il bâtit votre maison avec Son amour. Gardez Jésus au centre, et la paix y habitera.',
      es: 'Dios ama a tu familia y está edificando tu hogar con Su amor. Mantén a Jesús en el centro, y la paz habitará allí.',
      pt: 'Deus ama a sua família e está edificando a sua casa com o amor dEle. Mantenha Jesus no centro, e a paz habitará ali.',
    },
  },
  salvation: {
    label: { en: 'salvation', fr: 'le salut', es: 'la salvación', pt: 'a salvação' },
    keywords: [
      'salvation', 'saved', 'savior', 'saviour', 'born again', 'eternal life',
      'salut', 'sauveur', 'sauve', 'vie eternelle',
      'salvacion', 'salvador', 'salvo', 'vida eterna',
      'salvacao', 'salvador', 'salvo', 'vida eterna',
    ],
    verses: [
      { reference: 'John 3:16', text: 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.' },
      { reference: 'Romans 10:9', text: 'That if thou shalt confess with thy mouth the Lord Jesus, and shalt believe in thine heart that God hath raised him from the dead, thou shalt be saved.' },
    ],
    encouragement: {
      en: 'Salvation is God’s gift of love in Jesus Christ. Whoever believes in Him receives forgiveness and everlasting life.',
      fr: 'Le salut est le don d’amour de Dieu en Jésus-Christ. Quiconque croit en Lui reçoit le pardon et la vie éternelle.',
      es: 'La salvación es el don de amor de Dios en Jesucristo. Todo el que cree en Él recibe perdón y vida eterna.',
      pt: 'A salvação é o dom de amor de Deus em Jesus Cristo. Quem crê nEle recebe perdão e vida eterna.',
    },
  },
  thanksgiving: {
    label: { en: 'thanksgiving', fr: 'la reconnaissance', es: 'la acción de gracias', pt: 'a gratidão' },
    keywords: [
      'thanksgiving', 'thankful', 'gratitude', 'grateful', 'thank god',
      'reconnaissance', 'merci seigneur', 'action de grace',
      'accion de gracias', 'agradecido', 'gratitud',
      'gratidao', 'agradecido', 'acao de gracas',
    ],
    verses: [
      { reference: 'Psalm 100:4', text: 'Enter into his gates with thanksgiving, and into his courts with praise: be thankful unto him, and bless his name.' },
      { reference: '1 Thessalonians 5:18', text: 'In every thing give thanks: for this is the will of God in Christ Jesus concerning you.' },
    ],
    encouragement: {
      en: 'A thankful heart sees God’s goodness everywhere. Today, thank Jesus for His love and for every blessing.',
      fr: 'Un cœur reconnaissant voit la bonté de Dieu partout. Aujourd’hui, remerciez Jésus pour Son amour et pour chaque bénédiction.',
      es: 'Un corazón agradecido ve la bondad de Dios en todas partes. Hoy, da gracias a Jesús por Su amor y por cada bendición.',
      pt: 'Um coração agradecido vê a bondade de Deus em todo lugar. Hoje, agradeça a Jesus pelo amor dEle e por cada bênção.',
    },
  },
  hope: {
    label: { en: 'hope', fr: 'l’espérance', es: 'la esperanza', pt: 'a esperança' },
    keywords: [
      'hope', 'hopeful', 'hopeless',
      'esperance',
      'esperanza',
      'esperanca',
    ],
    verses: [
      { reference: 'Romans 15:13', text: 'Now the God of hope fill you with all joy and peace in believing, that ye may abound in hope, through the power of the Holy Ghost.' },
      { reference: 'Lamentations 3:22-23', text: 'It is of the LORD’s mercies that we are not consumed, because his compassions fail not. They are new every morning: great is thy faithfulness.' },
    ],
    encouragement: {
      en: 'In Jesus, hope is alive. God’s mercies are new every morning, and your future is in His loving hands.',
      fr: 'En Jésus, l’espérance est vivante. Les bontés de Dieu se renouvellent chaque matin, et votre avenir est entre Ses mains aimantes.',
      es: 'En Jesús, la esperanza está viva. Las misericordias de Dios son nuevas cada mañana, y tu futuro está en Sus manos amorosas.',
      pt: 'Em Jesus, a esperança está viva. As misericórdias de Deus se renovam cada manhã, e o seu futuro está nas mãos amorosas dEle.',
    },
  },
  peace: {
    label: { en: 'peace', fr: 'la paix', es: 'la paz', pt: 'a paz' },
    keywords: [
      'peace', 'peaceful', 'calm', 'rest',
      'paix', 'calme', 'repos',
      'paz', 'calma', 'descanso',
      'paz', 'calma', 'descanso',
    ],
    verses: [
      { reference: 'John 14:27', text: 'Peace I leave with you, my peace I give unto you: not as the world giveth, give I unto you. Let not your heart be troubled, neither let it be afraid.' },
      { reference: 'Isaiah 26:3', text: 'Thou wilt keep him in perfect peace, whose mind is stayed on thee: because he trusteth in thee.' },
    ],
    encouragement: {
      en: 'Jesus gives a peace the world cannot give. Rest your heart in Him today and breathe in His calm.',
      fr: 'Jésus donne une paix que le monde ne peut pas donner. Reposez votre cœur en Lui aujourd’hui et respirez Son calme.',
      es: 'Jesús da una paz que el mundo no puede dar. Descansa tu corazón en Él hoy y respira Su calma.',
      pt: 'Jesus dá uma paz que o mundo não pode dar. Descanse o seu coração nEle hoje e respire a calma dEle.',
    },
  },
  love: {
    label: { en: 'love', fr: 'l’amour', es: 'el amor', pt: 'o amor' },
    keywords: [
      'love', 'loved', 'loving',
      'amour', 'aime',
      'amor', 'ama',
      'amor', 'ama',
    ],
    verses: [
      { reference: '1 John 4:19', text: 'We love him, because he first loved us.' },
      { reference: 'John 13:34', text: 'A new commandment I give unto you, That ye love one another; as I have loved you, that ye also love one another.' },
    ],
    encouragement: {
      en: 'You are deeply loved by God. His love in Jesus fills your heart so you can love others with joy.',
      fr: 'Vous êtes profondément aimé de Dieu. Son amour en Jésus remplit votre cœur afin que vous puissiez aimer les autres avec joie.',
      es: 'Eres profundamente amado por Dios. Su amor en Jesús llena tu corazón para que puedas amar a otros con gozo.',
      pt: 'Você é profundamente amado por Deus. O amor dEle em Jesus enche o seu coração para que você possa amar os outros com alegria.',
    },
  },
  forgiveness: {
    label: { en: 'forgiveness', fr: 'le pardon', es: 'el perdón', pt: 'o perdão' },
    keywords: [
      'forgiveness', 'forgive', 'forgiven',
      'pardon', 'pardonner', 'pardonne',
      'perdon', 'perdonar', 'perdonado',
      'perdao', 'perdoar', 'perdoado',
    ],
    verses: [
      { reference: '1 John 1:9', text: 'If we confess our sins, he is faithful and just to forgive us our sins, and to cleanse us from all unrighteousness.' },
      { reference: 'Colossians 3:13', text: 'Forbearing one another, and forgiving one another, if any man have a quarrel against any: even as Christ forgave you, so also do ye.' },
    ],
    encouragement: {
      en: 'In Jesus there is full forgiveness and a new beginning. Receive His grace, and let His love free your heart.',
      fr: 'En Jésus, il y a un pardon complet et un nouveau départ. Recevez Sa grâce, et laissez Son amour libérer votre cœur.',
      es: 'En Jesús hay perdón completo y un nuevo comienzo. Recibe Su gracia y deja que Su amor libere tu corazón.',
      pt: 'Em Jesus há perdão completo e um novo começo. Receba a graça dEle e deixe o amor dEle libertar o seu coração.',
    },
  },
  guidance: {
    label: { en: 'guidance', fr: 'la direction de Dieu', es: 'la guía de Dios', pt: 'a orientação de Deus' },
    keywords: [
      'guidance', 'guide', 'direction', 'decision', 'wisdom', 'what should i do',
      'direction', 'decision', 'sagesse', 'guider',
      'guia', 'decision', 'sabiduria', 'guiar',
      'orientacao', 'decisao', 'sabedoria', 'guiar',
    ],
    verses: [
      { reference: 'Proverbs 3:5-6', text: 'Trust in the LORD with all thine heart; and lean not unto thine own understanding. In all thy ways acknowledge him, and he shall direct thy paths.' },
      { reference: 'Psalm 32:8', text: 'I will instruct thee and teach thee in the way which thou shalt go: I will guide thee with mine eye.' },
    ],
    encouragement: {
      en: 'God delights to guide His children. Trust Jesus with this decision, listen to His Word, and He will direct your path.',
      fr: 'Dieu aime guider Ses enfants. Confiez cette décision à Jésus, écoutez Sa Parole, et Il dirigera votre chemin.',
      es: 'A Dios le encanta guiar a Sus hijos. Confía esta decisión a Jesús, escucha Su Palabra, y Él dirigirá tu camino.',
      pt: 'Deus ama guiar os filhos dEle. Confie esta decisão a Jesus, ouça a Palavra dEle, e Ele dirigirá o seu caminho.',
    },
  },
};

// ------------------------------------------------------------------
// Faith Chat topics (Endel, 2026-12-16): Scripture-grounded answers
// for the Messages Faith Chat bot — God, truth of the Bible, the
// Gospel, Jesus is God, Holy Spirit, heaven, and suffering handled
// gently (salvation / prayer / forgiveness are intents above).
// Topic detection uses strong phrases so it wins over generic
// intents only when the question is really about the topic.
// ------------------------------------------------------------------

const TOPICS = {
  jesus_is_god: {
    label: { en: 'Jesus is God', fr: 'Jésus est Dieu', es: 'Jesús es Dios', pt: 'Jesus é Deus' },
    keywords: [
      'jesus is god', 'is jesus god', 'jesus est dieu', 'jesus dieu',
      'jesus es dios', 'jesus e deus', 'divinity of jesus', 'jesus divine',
      'god the son', 'dieu le fils', 'dios hijo', 'deus filho',
      'trinity', 'trinite', 'trinidad', 'trindade',
      'who is jesus', 'qui est jesus', 'quien es jesus', 'quem e jesus',
      'jesus', 'christ', 'cristo',
    ],
    verses: [
      { reference: 'John 1:1', text: 'In the beginning was the Word, and the Word was with God, and the Word was God.' },
      { reference: 'Colossians 2:9', text: 'For in him dwelleth all the fulness of the Godhead bodily.' },
      { reference: 'Hebrews 1:8', text: 'But unto the Son he saith, Thy throne, O God, is for ever and ever: a sceptre of righteousness is the sceptre of thy kingdom.' },
    ],
    encouragement: {
      en: 'Yes — Jesus is God. The Bible teaches that the Word was God, and that in Jesus dwells all the fulness of the Godhead bodily. He is not only a teacher: He is God come to us in love to save us. You can trust Him with your whole heart.',
      fr: 'Oui — Jésus est Dieu. La Bible enseigne que la Parole était Dieu, et qu’en Jésus habite corporellement toute la plénitude de la divinité. Il n’est pas seulement un enseignant : Il est Dieu venu à nous par amour pour nous sauver. Vous pouvez Lui faire confiance de tout votre cœur.',
      es: 'Sí: Jesús es Dios. La Biblia enseña que el Verbo era Dios, y que en Jesús habita corporalmente toda la plenitud de la Deidad. No es solo un maestro: es Dios que vino a nosotros en amor para salvarnos. Puedes confiar en Él con todo tu corazón.',
      pt: 'Sim — Jesus é Deus. A Bíblia ensina que o Verbo era Deus, e que em Jesus habita corporalmente toda a plenitude da divindade. Ele não é apenas um mestre: Ele é Deus que veio a nós em amor para nos salvar. Você pode confiar nEle de todo o coração.',
    },
    next: ['gospel', 'salvation', 'prayer'],
  },
  gospel: {
    label: { en: 'the Gospel', fr: 'l’Évangile', es: 'el Evangelio', pt: 'o Evangelho' },
    keywords: [
      'gospel', 'evangile', 'evangelio', 'evangelho',
      'good news', 'bonne nouvelle', 'buenas nuevas', 'boas novas',
      'jesus', 'christ', 'salvation',
    ],
    verses: [
      { reference: 'Romans 1:16', text: 'For I am not ashamed of the gospel of Christ: for it is the power of God unto salvation to every one that believeth; to the Jew first, and also to the Greek.' },
      { reference: 'John 14:6', text: 'Jesus saith unto him, I am the way, the truth, and the life: no man cometh unto the Father, but by me.' },
      { reference: 'John 3:16', text: 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.' },
    ],
    encouragement: {
      en: 'The Gospel is the Good News: God loves you, and Jesus came, died and rose again so that whoever believes in Him receives forgiveness and everlasting life. It is a gift of grace — you can receive Jesus today by faith and prayer.',
      fr: 'L’Évangile est la Bonne Nouvelle : Dieu vous aime, et Jésus est venu, Il est mort et ressuscité afin que quiconque croit en Lui reçoive le pardon et la vie éternelle. C’est un don de grâce — vous pouvez recevoir Jésus aujourd’hui par la foi et la prière.',
      es: 'El Evangelio es la Buena Nueva: Dios te ama, y Jesús vino, murió y resucitó para que todo el que cree en Él reciba perdón y vida eterna. Es un don de gracia: puedes recibir a Jesús hoy por la fe y la oración.',
      pt: 'O Evangelho é a Boa Nova: Deus ama você, e Jesus veio, morreu e ressuscitou para que quem crê nEle receba perdão e vida eterna. É um dom da graça — você pode receber Jesus hoje pela fé e pela oração.',
    },
    next: ['salvation', 'jesus_is_god', 'prayer'],
  },
  bible_truth: {
    label: { en: 'the truth of the Bible', fr: 'la vérité de la Bible', es: 'la verdad de la Biblia', pt: 'a verdade da Bíblia' },
    keywords: [
      'bible true', 'is the bible true', 'truth of the bible', 'bible inspired',
      'trust the bible', 'scripture inspired', 'word of god true',
      'bible vraie', 'verite de la bible', 'bible inspiree',
      'biblia verdadera', 'verdad de la biblia', 'biblia inspirada',
      'biblia verdadeira', 'verdade da biblia', 'biblia inspirada',
      'bible', 'biblia', 'scripture', 'word of god',
    ],
    verses: [
      { reference: '2 Timothy 3:16', text: 'All scripture is given by inspiration of God, and is profitable for doctrine, for reproof, for correction, for instruction in righteousness:' },
      { reference: 'John 17:17', text: 'Sanctify them through thy truth: thy word is truth.' },
    ],
    encouragement: {
      en: 'Yes, we can trust the Bible: it is given by inspiration of God, and Jesus Himself prayed, “Thy word is truth.” As you read it, God speaks to your heart and leads you to Jesus, who is the Truth.',
      fr: 'Oui, nous pouvons faire confiance à la Bible : elle est inspirée de Dieu, et Jésus Lui-même a prié : « Ta parole est la vérité. » En la lisant, Dieu parle à votre cœur et vous conduit à Jésus, qui est la Vérité.',
      es: 'Sí, podemos confiar en la Biblia: es inspirada por Dios, y Jesús mismo oró: «Tu palabra es verdad». Al leerla, Dios habla a tu corazón y te lleva a Jesús, que es la Verdad.',
      pt: 'Sim, podemos confiar na Bíblia: ela é inspirada por Deus, e o próprio Jesus orou: «A tua palavra é a verdade». Ao lê-la, Deus fala ao seu coração e conduz você a Jesus, que é a Verdade.',
    },
    next: ['gospel', 'jesus_is_god', 'faith'],
  },
  god: {
    label: { en: 'who is God', fr: 'qui est Dieu', es: 'quién es Dios', pt: 'quem é Deus' },
    keywords: [
      'who is god', 'qui est dieu', 'quien es dios', 'quem e deus',
      'does god exist', 'dieu existe', 'dios existe', 'deus existe',
      'nature of god', 'god creator', 'dieu createur', 'dios creador', 'deus criador',
      'tell me about god', 'parle moi de dieu', 'hablame de dios', 'fale de deus',
      'god', 'dieu', 'dios', 'deus', 'creator',
    ],
    verses: [
      { reference: 'Genesis 1:1', text: 'In the beginning God created the heaven and the earth.' },
      { reference: 'John 4:24', text: 'God is a Spirit: and they that worship him must worship him in spirit and in truth.' },
    ],
    encouragement: {
      en: 'God is the Creator of heaven and earth, holy and full of love. He made you, He knows you, and He has revealed Himself most clearly in Jesus Christ, so that you can know Him personally and live in His love.',
      fr: 'Dieu est le Créateur du ciel et de la terre, saint et plein d’amour. Il vous a créé, Il vous connaît, et Il s’est révélé le plus clairement en Jésus-Christ, afin que vous puissiez Le connaître personnellement et vivre dans Son amour.',
      es: 'Dios es el Creador del cielo y de la tierra, santo y lleno de amor. Él te hizo, te conoce, y se ha revelado más claramente en Jesucristo, para que puedas conocerlo personalmente y vivir en Su amor.',
      pt: 'Deus é o Criador do céu e da terra, santo e cheio de amor. Ele criou você, conhece você, e revelou-Se mais claramente em Jesus Cristo, para que você possa conhecê-Lo pessoalmente e viver no amor dEle.',
    },
    next: ['jesus_is_god', 'gospel', 'prayer'],
  },
  holy_spirit: {
    label: { en: 'the Holy Spirit', fr: 'le Saint-Esprit', es: 'el Espíritu Santo', pt: 'o Espírito Santo' },
    keywords: [
      'holy spirit', 'holy ghost', 'saint esprit', 'esprit saint',
      'espiritu santo', 'espirito santo',
      'spirit', 'esprit', 'espiritu', 'espirito',
    ],
    verses: [
      { reference: 'John 14:26', text: 'But the Comforter, which is the Holy Ghost, whom the Father will send in my name, he shall teach you all things, and bring all things to your remembrance, whatsoever I have said unto you.' },
      { reference: 'Acts 1:8', text: 'But ye shall receive power, after that the Holy Ghost is come upon you: and ye shall be witnesses unto me both in Jerusalem, and in all Judaea, and in Samaria, and unto the uttermost part of the earth.' },
    ],
    encouragement: {
      en: 'The Holy Spirit is God with us: the Comforter Jesus promised. He teaches us, reminds us of Jesus’ words, fills us with power and love, and guides us into all truth. Ask the Father, and He delights to give Him to you.',
      fr: 'Le Saint-Esprit est Dieu avec nous : le Consolateur que Jésus a promis. Il nous enseigne, nous rappelle les paroles de Jésus, nous remplit de puissance et d’amour, et nous guide dans toute la vérité. Demandez au Père, et Il se réjouit de vous Le donner.',
      es: 'El Espíritu Santo es Dios con nosotros: el Consolador que Jesús prometió. Él nos enseña, nos recuerda las palabras de Jesús, nos llena de poder y amor, y nos guía a toda verdad. Pide al Padre, y Él se deleita en dártelo.',
      pt: 'O Espírito Santo é Deus conosco: o Consolador que Jesus prometeu. Ele ensina-nos, lembra-nos das palavras de Jesus, enche-nos de poder e amor, e guia-nos em toda a verdade. Peça ao Pai, e Ele tem alegria em dá-Lo a você.',
    },
    next: ['prayer', 'gospel', 'faith'],
  },
  heaven: {
    label: { en: 'heaven', fr: 'le paradis', es: 'el cielo', pt: 'o céu' },
    keywords: [
      'heaven', 'paradis', 'cielo', 'ceu',
      'life after death', 'vie apres la mort', 'vida despues de la muerte', 'vida apos a morte',
      'eternal life', 'vie eternelle', 'vida eterna',
    ],
    verses: [
      { reference: 'John 14:2', text: 'In my Father’s house are many mansions: if it were not so, I would have told you. I go to prepare a place for you.' },
      { reference: 'Revelation 21:4', text: 'And God shall wipe away all tears from their eyes; and there shall be no more death, neither sorrow, nor crying, neither shall there be any more pain: for the former things are passed away.' },
    ],
    encouragement: {
      en: 'Heaven is real and full of joy: Jesus is preparing a place for those who believe in Him, where God wipes away every tear. This hope gives us peace today and a beautiful future with Him forever.',
      fr: 'Le paradis est réel et plein de joie : Jésus prépare une place pour ceux qui croient en Lui, où Dieu essuiera toute larme. Cette espérance nous donne la paix aujourd’hui et un bel avenir avec Lui pour toujours.',
      es: 'El cielo es real y lleno de gozo: Jesús está preparando un lugar para los que creen en Él, donde Dios enjugará toda lágrima. Esta esperanza nos da paz hoy y un futuro hermoso con Él para siempre.',
      pt: 'O céu é real e cheio de alegria: Jesus está preparando um lugar para os que crêem nEle, onde Deus enxugará toda lágrima. Esta esperança dá-nos paz hoje e um futuro lindo com Ele para sempre.',
    },
    next: ['salvation', 'hope', 'gospel'],
  },
  suffering: {
    label: { en: 'suffering and God’s comfort', fr: 'la souffrance et le réconfort de Dieu', es: 'el sufrimiento y el consuelo de Dios', pt: 'o sofrimento e o consolo de Deus' },
    keywords: [
      'why suffering', 'why do people suffer', 'why does god allow', 'why pain',
      'pourquoi la souffrance', 'pourquoi souffrir', 'pourquoi dieu permet',
      'por que el sufrimiento', 'por que dios permite',
      'por que o sofrimento', 'por que deus permite', 'por que sofrer',
      'suffering', 'souffrance', 'sufrimiento', 'sofrimento',
      'comfort', 'hope', 'jesus',
    ],
    verses: [
      { reference: 'Psalm 34:18', text: 'The LORD is nigh unto them that are of a broken heart; and saveth such as be of a contrite spirit.' },
      { reference: 'John 16:33', text: 'These things I have spoken unto you, that in me ye might have peace. In the world ye shall have tribulation: but be of good cheer; I have overcome the world.' },
      { reference: 'Romans 8:28', text: 'And we know that all things work together for good to them that love God, to them who are the called according to his purpose.' },
    ],
    encouragement: {
      en: 'This is a deep question, and God is not far from you in it. The Bible does not hide our tears: the LORD is near to the broken-hearted. Jesus Himself suffered, He overcame, and in Him we have peace and hope. Bring your pain to Him in prayer — He cares, and one day He will wipe away every tear.',
      fr: 'C’est une question profonde, et Dieu n’est pas loin de vous. La Bible ne cache pas nos larmes : l’Éternel est près de ceux qui ont le cœur brisé. Jésus Lui-même a souffert, Il a vaincu, et en Lui nous avons la paix et l’espérance. Apportez-Lui votre douleur dans la prière — Il s’en soucie, et un jour Il essuiera toute larme.',
      es: 'Es una pregunta profunda, y Dios no está lejos de ti. La Biblia no esconde nuestras lágrimas: el Señor está cerca de los quebrantados de corazón. Jesús mismo sufrió, venció, y en Él tenemos paz y esperanza. Trae tu dolor a Él en oración: Él se preocupa, y un día enjugará toda lágrima.',
      pt: 'É uma pergunta profunda, e Deus não está longe de você. A Bíblia não esconde as nossas lágrimas: o Senhor está perto dos quebrantados de coração. O próprio Jesus sofreu, venceu, e nEle temos paz e esperança. Leve a sua dor a Ele em oração — Ele importa-Se, e um dia enxugará toda lágrima.',
    },
    next: ['comfort', 'hope', 'prayer'],
  },
};

// Strong-phrase topic patterns (checked before generic intents).
// The trailing generic keywords in each topic are for card finding
// only and are not used for topic detection.
const TOPIC_PATTERNS = {
  jesus_is_god: [
    'jesus is god', 'is jesus god', 'jesus est dieu', 'jesus dieu',
    'jesus es dios', 'jesus e deus', 'divinity of jesus', 'jesus divine',
    'god the son', 'dieu le fils', 'dios hijo', 'deus filho',
    'trinity', 'trinite', 'trinidad', 'trindade',
    'who is jesus', 'qui est jesus', 'quien es jesus', 'quem e jesus',
  ],
  gospel: [
    'gospel', 'evangile', 'evangelio', 'evangelho',
    'good news', 'bonne nouvelle', 'buenas nuevas', 'boas novas',
  ],
  bible_truth: [
    'bible true', 'is the bible true', 'truth of the bible', 'bible inspired',
    'trust the bible', 'scripture inspired', 'word of god true',
    'bible vraie', 'verite de la bible', 'bible inspiree',
    'biblia verdadera', 'verdad de la biblia', 'biblia inspirada',
    'biblia verdadeira', 'verdade da biblia',
  ],
  god: [
    'who is god', 'qui est dieu', 'quien es dios', 'quem e deus',
    'does god exist', 'dieu existe', 'dios existe', 'deus existe',
    'nature of god', 'god creator', 'dieu createur', 'dios creador', 'deus criador',
    'tell me about god', 'parle moi de dieu', 'hablame de dios', 'fale de deus',
  ],
  holy_spirit: [
    'holy spirit', 'holy ghost', 'saint esprit', 'esprit saint',
    'espiritu santo', 'espirito santo',
  ],
  heaven: [
    'heaven', 'paradis', 'cielo', 'ceu',
    'life after death', 'vie apres la mort', 'vida despues de la muerte', 'vida apos a morte',
  ],
  suffering: [
    'why suffering', 'why do people suffer', 'why does god allow', 'why pain',
    'pourquoi la souffrance', 'pourquoi souffrir', 'pourquoi dieu permet',
    'por que el sufrimiento', 'por que dios permite',
    'por que o sofrimento', 'por que deus permite', 'por que sofrer',
    'suffering', 'souffrance', 'sufrimiento', 'sofrimento',
  ],
};

function defFor(key) {
  return TOPICS[key] || INTENTS[key] || null;
}

function detectTopic(text) {
  const haystack = discovery.normalize(text);
  let best = null;
  let bestScore = 0;
  for (const [topic, patterns] of Object.entries(TOPIC_PATTERNS)) {
    let score = 0;
    for (const pattern of patterns) {
      if (discovery.matchesKeyword(haystack, pattern)) {
        score += pattern.includes(' ') ? 2 : 1;
      }
    }
    if (score > bestScore) { best = topic; bestScore = score; }
  }
  return best;
}

const FOLLOWUP_PHRASES = [
  'tell me more', 'more please', 'continue', 'go on', 'and then',
  'what else', 'explain more', 'more',
  'dis moi plus', 'dis m en plus', 'explique plus', 'plus',
  'cuentame mas', 'dime mas', 'explica mas', 'sigue', 'mas',
  'conte me mais', 'conte mais', 'me conta mais', 'explica mais', 'continua', 'mais',
  'why', 'pourquoi', 'por que', 'porque',
];

const DEEPER = {
  en: 'Let us go deeper together. ',
  fr: 'Allons plus loin ensemble. ',
  es: 'Profundicemos juntos. ',
  pt: 'Vamos mais fundo juntos. ',
};

function isFollowUp(text) {
  const haystack = discovery.normalize(text).trim();
  return FOLLOWUP_PHRASES.some(
    (phrase) => haystack === phrase || discovery.matchesKeyword(haystack, phrase) && haystack.split(/\s+/).length <= 4
  );
}


const DEFAULT_INTENT = 'encouragement';


// Prayer phrasing per Faith Chat topic (topic labels read awkwardly
// inside the generic prayer template).
const TOPIC_PRAYER_LABELS = {
  jesus_is_god: { en: 'to know Jesus, true God, more deeply', fr: 'connaître Jésus, vrai Dieu, plus profondément', es: 'conocer a Jesús, Dios verdadero, más profundamente', pt: 'conhecer Jesus, verdadeiro Deus, mais profundamente' },
  gospel: { en: 'to receive the Good News', fr: 'recevoir la Bonne Nouvelle', es: 'recibir la Buena Nueva', pt: 'receber a Boa Nova' },
  bible_truth: { en: 'to trust Your Word, which is truth', fr: 'faire confiance à Ta Parole, qui est la vérité', es: 'confiar en Tu Palabra, que es verdad', pt: 'confiar na Tua Palavra, que é a verdade' },
  god: { en: 'to know You, my Creator', fr: 'Te connaître, mon Créateur', es: 'conocerte, mi Creador', pt: 'conhecer-Te, meu Criador' },
  holy_spirit: { en: 'to be filled with the Holy Spirit', fr: 'être rempli du Saint-Esprit', es: 'ser lleno del Espíritu Santo', pt: 'ser cheio do Espírito Santo' },
  heaven: { en: 'for the hope of heaven', fr: 'l’espérance du paradis', es: 'la esperanza del cielo', pt: 'a esperança do céu' },
  suffering: { en: 'for comfort in suffering', fr: 'le réconfort dans la souffrance', es: 'consuelo en el sufrimiento', pt: 'consolo no sofrimento' },
};

const PRAYER_TEMPLATES = {
  en: (label) => `Lord Jesus, thank You for Your love. I bring You my need for ${label}; fill my heart with faith, hope and peace, and guide me today. Amen.`,
  fr: (label) => `Seigneur Jésus, merci pour Ton amour. Je Te confie mon besoin : ${label}. Remplis mon cœur de foi, d’espérance et de paix, et guide-moi aujourd’hui. Amen.`,
  es: (label) => `Señor Jesús, gracias por Tu amor. Te entrego mi necesidad: ${label}. Llena mi corazón de fe, esperanza y paz, y guíame hoy. Amén.`,
  pt: (label) => `Senhor Jesus, obrigado pelo Teu amor. Entrego a Ti a minha necessidade: ${label}. Enche o meu coração de fé, esperança e paz, e guia-me hoje. Amém.`,
};

const REFUSAL = {
  en: 'This platform is a house of faith: we share only what edifies — Jesus exalted, hope, faith and the love of God, with no violence, political or explicit content. Let us turn together to an edifying topic instead.',
  fr: 'Cette plateforme est une maison de foi : nous partageons seulement ce qui édifie — Jésus exalté, l’espérance, la foi et l’amour de Dieu, sans violence, sans politique et sans contenu explicite. Tournons-nous plutôt vers un sujet édifiant.',
  es: 'Esta plataforma es una casa de fe: compartimos solo lo que edifica — Jesús exaltado, esperanza, fe y el amor de Dios, sin violencia, sin política y sin contenido explícito. Volvámonos mejor a un tema edificante.',
  pt: 'Esta plataforma é uma casa de fé: compartilhamos somente o que edifica — Jesus exaltado, esperança, fé e o amor de Deus, sem violência, sem política e sem conteúdo explícito. Vamos voltar-nos para um tema edificante.',
};

const SUGGESTED_INTENTS = ['comfort', 'healing', 'worship', 'prayer', 'hope', 'peace', 'faith', 'encouragement'];

function suggestions(language, topic = null) {
  const next = (topic && TOPICS[topic] && TOPICS[topic].next) || [];
  const keys = [...next, 'gospel', 'jesus_is_god', ...SUGGESTED_INTENTS]
    .filter((key, index, all) => all.indexOf(key) === index && key !== topic)
    .slice(0, 8);
  return keys.map((key) => ({
    intent: key,
    topic: TOPICS[key] ? key : null,
    label: defFor(key).label[language],
    query: defFor(key).label[language],
  }));
}

function detectLanguage(text) {
  const haystack = discovery.normalize(text);
  const markers = {
    fr: ['je', 'vous', 'merci', 'dieu', 'seigneur', 'priere', 'guerison', 'paix', 'foi', 'besoin', 'cherche'],
    es: ['yo', 'gracias', 'dios', 'senor', 'oracion', 'sanidad', 'paz', 'necesito', 'busco', 'quiero'],
    pt: ['eu', 'obrigado', 'obrigada', 'deus', 'senhor', 'oracao', 'cura', 'preciso', 'busco', 'quero'],
    en: ['i', 'please', 'thank', 'need', 'help', 'looking', 'want', 'pray'],
  };
  let best = 'en';
  let bestScore = 0;
  for (const [lang, words] of Object.entries(markers)) {
    const score = words.filter((w) => discovery.matchesKeyword(haystack, w)).length;
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return best;
}

function detectIntentMatch(text) {
  const haystack = discovery.normalize(text);
  let best = null;
  let bestScore = 0;
  for (const [intent, def] of Object.entries(INTENTS)) {
    let score = 0;
    for (const keyword of def.keywords) {
      if (discovery.matchesKeyword(haystack, keyword)) {
        score += keyword.includes(' ') ? 2 : 1;
      }
    }
    if (score > bestScore) { best = intent; bestScore = score; }
  }
  return { intent: best, score: bestScore };
}

function detectIntent(text) {
  return detectIntentMatch(text).intent || DEFAULT_INTENT;
}

// ------------------------------------------------------------------
// Platform search (DB content + books catalog). Blog posts and daily
// verses live in the frontend's static content, not the API DB — the
// frontend searches those locally and merges them with these groups.
// ------------------------------------------------------------------

function truncate(text, max = 300) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

async function searchPlatform(db, query, limitPerGroup = 20) {
  const terms = queryTerms(query);
  const phrase = discovery.normalize(query).trim();
  const matchTerms = phrase.includes(' ') ? [phrase, ...terms] : terms;

  const rank = (items) =>
    items
      .filter((item) => item._score > 0)
      .sort((a, b) => b._score - a._score || String(b.date || '').localeCompare(String(a.date || '')))
      .slice(0, limitPerGroup)
      .map(({ _score, ...item }) => item);

  const [posts, portfolios, churches, prayers, community] = await Promise.all([
    db.listPosts(500),
    db.listPortfolios(500),
    db.listChurches(500),
    db.listPrayers(500),
    db.listCommunity(500),
  ]);

  const results = {
    posts: rank(
      posts
        .filter((p) => !isSearchBlockedText(p.text, p.author_name))
        .map((p) => ({
          type: 'post',
          id: p.id,
          title: truncate(p.text, 140) || null,
          text: truncate(p.text),
          media_url: p.media_url || null,
          image_url: p.image_url || p.image_path || null,
          category: p.category || null,
          author: p.author_name || null,
          date: p.created_at || null,
          source: p.source || null,
          platform: p.media_platform || null,
          _score: scoreMatch(p.text, `${p.author_name || ''} ${p.category || ''}`, matchTerms),
        }))
    ),
    portfolios: rank(
      portfolios
        .filter((p) => !isSearchBlockedText(p.name, p.bio))
        .map((p) => ({
          type: 'portfolio',
          id: p.id,
          title: p.name,
          text: truncate(p.bio),
          media_url: null,
          image_url: p.picture_url || p.picture_path || null,
          category: null,
          author: p.name,
          date: p.created_at || null,
          url: p.website || null,
          _score: scoreMatch(p.name, p.bio, matchTerms),
        }))
    ),
    churches: rank(
      churches
        .filter((c) => !isSearchBlockedText(c.name, c.city, c.country))
        .map((c) => ({
          type: 'church',
          id: c.id,
          title: c.name,
          text: truncate([c.city, c.province, c.country, c.service_times].filter(Boolean).join(' · ')),
          media_url: null,
          image_url: null,
          category: null,
          author: null,
          date: c.created_at || null,
          url: c.website || null,
          _score: scoreMatch(c.name, `${c.city || ''} ${c.province || ''} ${c.country || ''}`, matchTerms),
        }))
    ),
    prayers: rank(
      prayers
        .filter((p) => !isSearchBlockedText(p.request, p.name))
        .map((p) => ({
          type: 'prayer',
          id: p.id,
          title: null,
          text: truncate(p.request),
          media_url: null,
          image_url: null,
          category: null,
          author: p.name || null,
          date: p.created_at || null,
          _score: scoreMatch(p.request, p.name, matchTerms),
        }))
    ),
    community: rank(
      community
        .filter((c) => !isSearchBlockedText(c.message, c.name))
        .map((c) => ({
          type: 'community',
          id: c.id,
          title: null,
          text: truncate(c.message),
          media_url: null,
          image_url: null,
          category: null,
          author: c.name || null,
          date: c.created_at || null,
          _score: scoreMatch(c.message, c.name, matchTerms),
        }))
    ),
    books: rank(
      books
        .listBooks()
        .filter((b) => !isSearchBlockedText(b.title, b.description, b.author))
        .map((b) => ({
          type: 'book',
          id: b.id,
          title: b.title,
          text: truncate(b.description),
          media_url: b.read_url,
          image_url: null,
          category: b.category || null,
          author: b.author,
          date: null,
          url: b.read_url,
          _score: scoreMatch(b.title, `${b.author} ${b.description} ${b.category}`, matchTerms),
        }))
    ),
  };

  const total = Object.values(results).reduce((sum, group) => sum + group.length, 0);
  return { results, total };
}

// ------------------------------------------------------------------
// Lawful web finding for the assistant.
// ------------------------------------------------------------------

// Small in-memory RSS cache so repeated questions do not refetch
// every trusted channel. 15 minutes per channel.
const rssCache = new Map();
const RSS_CACHE_MS = 15 * 60 * 1000;

async function fetchChannelRss(fetchImpl, channelId, timeoutMs = 5000) {
  const cached = rssCache.get(channelId);
  if (cached && Date.now() - cached.at < RSS_CACHE_MS) return cached.entries;
  const res = await fetchImpl(
    `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
    {
      headers: { 'User-Agent': 'JESUS-platform-assistant/1.0 (+https://jesuschristcanada.com)' },
      signal: AbortSignal.timeout(timeoutMs),
    }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const entries = discovery.parseYouTubeRss(await res.text());
  rssCache.set(channelId, { at: Date.now(), entries });
  return entries;
}

/**
 * Matching videos from trusted YouTube channels' public RSS feeds.
 * Blocklist always wins; a positive Christian signal is required
 * (trusted worship sources pass by source+category, as in discovery);
 * the title/description must match the question terms or the intent.
 * Any network failure simply yields fewer cards.
 */
async function findYouTubeCards(db, { terms, intent, fetchImpl = fetch, limit = 6, requirePositive = true } = {}) {
  let sources = [];
  try {
    sources = db && db.listDiscoverySources ? await db.listDiscoverySources() : [];
  } catch {
    sources = [];
  }
  if (!sources.length) sources = discovery.SEED_SOURCES;
  const channels = sources
    .filter(
      (s) =>
        s.platform === 'youtube' &&
        s.external_id &&
        s.enabled !== false &&
        !discovery.DISABLED_SOURCE_HANDLES.includes(s.handle)
    )
    .slice(0, 20);

  const matchTerms = [...new Set([...(terms || []), ...(defFor(intent)?.keywords || [])])];
  const settled = await Promise.allSettled(
    channels.map(async (source) => ({
      source,
      entries: await fetchChannelRss(fetchImpl, source.external_id),
    }))
  );

  const cards = [];
  const seen = new Set();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const { source, entries } = result.value;
    for (const entry of entries) {
      if (seen.has(entry.external_id)) continue;
      if ((requirePositive ? isBlockedText : isSearchBlockedText)(entry.title, entry.description, entry.author)) continue;
      const positive =
        discovery.hasPositiveChristianSignal({
          title: entry.title,
          description: entry.description,
          author_name: entry.author,
        }) ||
        source.trust === 'owner' ||
        (source.trust === 'trusted' && source.category === 'worship');
      if (requirePositive && !positive) continue;
      const score = scoreMatch(entry.title, entry.description, matchTerms);
      if (score <= 0) continue;
      seen.add(entry.external_id);
      cards.push({
        type: 'video',
        title: entry.title,
        url: entry.url,
        media_url: entry.url,
        platform: 'youtube',
        category:
          discovery.classifyCategory({
            title: entry.title,
            description: entry.description,
            author_name: entry.author || source.name,
            defaultCategory: source.category,
            platform: 'youtube',
          }) || null,
        thumbnail: entry.thumbnail || null,
        author: entry.author || source.name || null,
        date: entry.published_at || null,
        _score: score,
      });
    }
  }
  return cards
    .sort((a, b) => b._score - a._score || String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, limit)
    .map(({ _score, ...card }) => card);
}

function bookCards({ terms, intent, limit = 3 }) {
  const matchTerms = [...new Set([...(terms || []), ...(defFor(intent)?.keywords || [])])];
  const intentCategory = {
    worship: 'worship',
    prayer: 'encouragement',
    encouragement: 'encouragement',
    comfort: 'encouragement',
    hope: 'encouragement',
  }[intent];
  return books
    .listBooks()
    .filter((b) => !isBlockedText(b.title, b.description, b.author))
    .map((b) => ({
      book: b,
      score:
        scoreMatch(b.title, `${b.author} ${b.description} ${b.category}`, matchTerms) +
        (intentCategory && b.category === intentCategory ? 1 : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ book: b }) => ({
      type: 'book',
      title: b.title,
      url: b.read_url,
      media_url: b.read_url,
      platform: 'books',
      category: b.category || null,
      thumbnail: null,
      author: b.author,
      date: null,
    }));
}

function spotifyCards({ terms, intent, limit = 2 }) {
  const matchTerms = [...new Set([...(terms || []), ...(defFor(intent)?.keywords || [])])];
  return discovery.SEED_SPOTIFY_ITEMS
    .filter((item) => !isBlockedText(item.title, item.author_name))
    .map((item) => ({
      item,
      score:
        scoreMatch(item.title, `${item.author_name} ${item.category}`, matchTerms) +
        ((intent === 'worship' && item.category === 'worship') ||
        (intent === 'prayer' && item.category === 'podcast')
          ? 2
          : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ item }) => {
      const url = `https://open.spotify.com/${item.type}/${item.id}`;
      return {
        type: 'post',
        title: item.title,
        url,
        media_url: url,
        platform: 'spotify',
        category: item.category || null,
        thumbnail: item.image_url || null,
        author: item.author_name || null,
        date: null,
      };
    });
}

async function discoveryPostCards(db, { terms, intent, limit = 4 }) {
  const matchTerms = [...new Set([...(terms || []), ...(defFor(intent)?.keywords || [])])];
  let posts = [];
  try {
    posts = await db.listPosts(500);
  } catch {
    return [];
  }
  return posts
    .filter((p) => p.source === 'discovery' && !isBlockedText(p.text, p.author_name))
    .map((p) => ({
      post: p,
      score:
        scoreMatch(p.text, `${p.author_name || ''} ${p.category || ''}`, matchTerms) +
        (intent === 'worship' && p.category === 'worship' ? 1 : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ post: p }) => ({
      type: 'post',
      title: truncate(p.text, 140),
      url: p.media_url || null,
      media_url: p.media_url || null,
      platform: p.media_platform || null,
      category: p.category || null,
      thumbnail: p.image_url || p.image_path || null,
      author: p.author_name || null,
      date: p.created_at || null,
    }));
}


// ------------------------------------------------------------------
// Broad web search (Endel, 2026-12-19): encounter anything like
// Google, blocking only sexual/explicit, political, violent.
// Lawful public sources only, no scraping of search engines:
// Wikipedia OpenSearch, DuckDuckGo Instant Answers + autocomplete,
// Open Library, Bible API (reference lookup), trusted YouTube RSS,
// curated Spotify seeds and the platform books catalog.
// Every source degrades gracefully on network failure.
// ------------------------------------------------------------------

const SEARCH_REFUSAL = {
  en: 'This search is blocked here — sexual, political and violent content is not shown on JESUS. Try another search, and be blessed.',
  fr: 'Cette recherche est bloquée ici — les contenus sexuels, politiques et violents ne sont pas affichés sur JESUS. Essayez une autre recherche, et soyez béni.',
  es: 'Esta búsqueda está bloqueada aquí: el contenido sexual, político y violento no se muestra en JESUS. Prueba otra búsqueda, y sé bendecido.',
  pt: 'Esta busca está bloqueada aqui — conteúdo sexual, político e violento não é mostrado no JESUS. Tente outra busca, e seja abençoado.',
};

async function fetchJsonSafe(fetchImpl, url, timeoutMs = 6000) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'JESUS-platform-search/1.0 (+https://jesuschristcanada.com)', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function webCard(type, title, text, url, extra = {}) {
  return {
    type, title: truncate(title, 180) || null, text: truncate(text, 320),
    url: url || null, media_url: url || null,
    image_url: extra.image_url || null, thumbnail: extra.thumbnail || extra.image_url || null,
    category: extra.category || null, author: extra.author || null,
    date: extra.date || null, platform: extra.platform || null,
    source: extra.source || extra.platform || null,
  };
}

async function wikipediaCards(query, language, fetchImpl, limit = 8) {
  const lang = LANGUAGES.includes(language) ? language : 'en';
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=0&gsrlimit=${limit}&prop=extracts|pageimages&exintro=1&explaintext=1&exsentences=2&piprop=thumbnail&pithumbsize=320&format=json&origin=*`;
  const data = await fetchJsonSafe(fetchImpl, url);
  const pages = Object.values(data?.query?.pages || {})
    .sort((a, b) => (a.index || 99) - (b.index || 99));
  if (pages.length) {
    return pages.map((pg) => webCard('web', pg.title, pg.extract || '',
      `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(pg.title).replace(/ /g, '_'))}`,
      { platform: 'wikipedia', source: 'Wikipedia', image_url: pg.thumbnail?.source || null }))
      .filter((c) => c.url && !isSearchBlockedText(c.title, c.text));
  }
  // OpenSearch shape (also used by tests / fallback).
  const titles = Array.isArray(data?.[1]) ? data[1] : [];
  const descs = Array.isArray(data?.[2]) ? data[2] : [];
  const urls = Array.isArray(data?.[3]) ? data[3] : [];
  return titles.map((t, i) => webCard('web', t, descs[i] || '', urls[i], { platform: 'wikipedia', source: 'Wikipedia' }))
    .filter((c) => c.url && !isSearchBlockedText(c.title, c.text));
}

async function duckDuckGoCards(query, fetchImpl) {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const data = await fetchJsonSafe(fetchImpl, url);
  const cards = [];
  let instant = null;
  if (data?.AbstractText && data?.AbstractURL && !isSearchBlockedText(data.Heading, data.AbstractText)) {
    instant = webCard('web', data.Heading || query, data.AbstractText, data.AbstractURL,
      { platform: 'duckduckgo', source: data.AbstractSource || 'DuckDuckGo', image_url: data.Image || null });
    cards.push(instant);
  }
  const topics = [];
  const walk = (items) => { for (const it of items || []) { if (it?.Topics) walk(it.Topics); else if (it?.Text && it?.FirstURL) topics.push(it); } };
  walk(data?.RelatedTopics);
  for (const t of topics.slice(0, 8)) {
    const title = String(t.Text).split(' - ')[0];
    if (isSearchBlockedText(title, t.Text)) continue;
    cards.push(webCard('web', title, t.Text, t.FirstURL, { platform: 'duckduckgo', source: 'DuckDuckGo' }));
  }
  return { instant, cards };
}

async function openLibraryCards(query, fetchImpl, limit = 6) {
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=${limit}&fields=title,author_name,first_publish_year,key,cover_i`;
  const data = await fetchJsonSafe(fetchImpl, url);
  return (Array.isArray(data?.docs) ? data.docs : []).map((d) => webCard('book', d.title,
    [d.author_name?.[0], d.first_publish_year].filter(Boolean).join(' · '),
    d.key ? `https://openlibrary.org${d.key}` : null,
    { platform: 'openlibrary', source: 'Open Library', author: d.author_name?.[0] || null,
      image_url: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : null }))
    .filter((c) => c.url && !isSearchBlockedText(c.title, c.text, c.author));
}

async function bibleCards(query, fetchImpl) {
  const cards = [];
  // Reference lookup, e.g. "John 3:16", "Psalm 23", "1 Corinthians 13:4"
  if (/^[1-3]?\s?[A-Za-zÀ-ÿ ]+\s+\d+(:\d+(-\d+)?)?$/.test(query.trim())) {
    try {
      const data = await fetchJsonSafe(fetchImpl,
        `https://bible-api.com/${encodeURIComponent(query.trim())}?translation=kjv`);
      if (data?.text && data?.reference) {
        cards.push(webCard('verse', `${data.reference} (KJV)`, String(data.text).replace(/\s+/g, ' ').trim(),
          null, { platform: 'bible', source: 'Bible', author: 'KJV' }));
      }
    } catch { /* not a reference */ }
  }
  // Curated verses matching the topic/intent.
  const intent = detectIntent(query);
  const terms = queryTerms(query);
  for (const v of defFor(intent)?.verses || []) {
    if (cards.length >= 3) break;
    if (scoreMatch(v.reference, v.text, terms) > 0 || intent !== DEFAULT_INTENT) {
      cards.push(webCard('verse', `${v.reference} (KJV)`, v.text, null,
        { platform: 'bible', source: 'Bible', author: 'KJV' }));
    }
  }
  return cards.filter((c) => !isSearchBlockedText(c.title, c.text));
}

async function searchSuggestions(query, fetchImpl = fetch) {
  if (isSearchBlockedText(query)) return [];
  try {
    const data = await fetchJsonSafe(fetchImpl,
      `https://duckduckgo.com/ac/?q=${encodeURIComponent(query)}&type=list`, 4000);
    const list = Array.isArray(data?.[1]) ? data[1] : (Array.isArray(data) ? data.map((x) => x.phrase || x) : []);
    return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))]
      .filter((x) => !isSearchBlockedText(x)).slice(0, 8);
  } catch { return []; }
}

async function searchEverything(db, query, { language = 'en', limit = 20, fetchImpl = fetch } = {}) {
  const terms = queryTerms(query);
  const [platform, wiki, ddg, library, verses, videos, suggestions] = await Promise.all([
    searchPlatform(db, query, limit).catch(() => ({ results: {}, total: 0 })),
    wikipediaCards(query, language, fetchImpl).catch(() => []),
    duckDuckGoCards(query, fetchImpl).catch(() => ({ instant: null, cards: [] })),
    openLibraryCards(query, fetchImpl).catch(() => []),
    bibleCards(query, fetchImpl).catch(() => []),
    findYouTubeCards(db, { terms, intent: null, fetchImpl, limit: 8, requirePositive: false }).catch(() => []),
    searchSuggestions(query, fetchImpl).catch(() => []),
  ]);
  const seen = new Set();
  const dedupe = (cards) => (cards || []).filter((c) => {
    if (!c || isSearchBlockedText(c.title, c.text, c.author)) return false;
    const key = c.url || c.media_url || `${c.type}:${c.title}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  const music = dedupe(spotifyCards({ terms, intent: detectIntent(query), limit: 4 })
    .map((c) => ({ ...c, type: 'music', text: c.author || '', source: 'Spotify' })));
  const results = {
    web: dedupe([...(ddg.cards || []), ...wiki]).slice(0, 12),
    videos: dedupe(videos.map((c) => ({ ...c, text: c.author || '', source: 'YouTube' }))),
    music,
    books: dedupe([...(platform.results.books || []), ...library]).slice(0, 10),
    verses: dedupe(verses),
    posts: dedupe(platform.results.posts || []),
    portfolios: dedupe(platform.results.portfolios || []),
    churches: dedupe(platform.results.churches || []),
    prayers: dedupe(platform.results.prayers || []),
    community: dedupe(platform.results.community || []),
  };
  const total = Object.values(results).reduce((n, g) => n + g.length, 0);
  return { results, total, instant: ddg.instant || null, suggestions };
}

// Future AI wiring point: when ASSISTANT_AI_API_KEY is set in the
// environment, a model call can be added here and its answer merged
// with (never replacing) the content-rule checks above. Until then
// this returns null and the guided answer is used, honestly labelled.
async function maybeAiAnswer() {
  if (!process.env.ASSISTANT_AI_API_KEY) return null;
  return null;
}

async function answerQuestion(db, { question, language, history, name, user_id, fetchImpl } = {}) {
  const priorUserTexts = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'user' && typeof h.text === 'string')
    .map((h) => h.text);
  const followUp = isFollowUp(question);
  const lang = LANGUAGES.includes(language)
    ? language
    : detectLanguage(
        followUp && priorUserTexts.length
          ? priorUserTexts[priorUserTexts.length - 1]
          : question
      );

  if (isBlockedText(question)) {
    const message = REFUSAL[lang];
    return {
      blocked: true,
      language: lang,
      intent: null,
      topic: null,
      message,
      answer: message,
      encouragement: message,
      verses: [],
      verse: null,
      prayer: null,
      prayer_suggestion: null,
      cards: [],
      suggestions: suggestions(lang),
      assistant: { mode: 'guided', ai_configured: Boolean(process.env.ASSISTANT_AI_API_KEY) },
    };
  }

  // Faith Chat topic first (strong phrases), then generic intent.
  // Follow-ups ("tell me more", "why?", FR/ES/PT equivalents) and
  // short context-free questions inherit the topic/intent lightly
  // from the most recent user message in history.
  let topic = detectTopic(question);
  let intentMatch = detectIntentMatch(question);
  const shortQuestion = discovery.normalize(question).trim().split(/\s+/).length <= 6;
  if ((followUp || (!topic && !intentMatch.score && shortQuestion)) && priorUserTexts.length) {
    for (let i = priorUserTexts.length - 1; i >= 0; i -= 1) {
      const priorTopic = detectTopic(priorUserTexts[i]);
      const priorIntent = detectIntentMatch(priorUserTexts[i]);
      if (priorTopic || priorIntent.score) {
        if (!topic) topic = priorTopic;
        if (!intentMatch.score) intentMatch = priorIntent;
        break;
      }
    }
  }
  const intent = topic || intentMatch.intent || DEFAULT_INTENT;
  const def = defFor(intent);
  const terms = queryTerms(
    followUp && priorUserTexts.length
      ? `${priorUserTexts[priorUserTexts.length - 1]} ${question}`
      : question
  );
  const encouragement = (followUp && priorUserTexts.length ? DEEPER[lang] : '') + def.encouragement[lang];
  const prayer = PRAYER_TEMPLATES[lang](
    (TOPIC_PRAYER_LABELS[intent] && TOPIC_PRAYER_LABELS[intent][lang]) || def.label[lang]
  );
  const verses = def.verses.map((v) => ({ ...v, version: 'KJV' }));

  // Lawful finding; every source degrades gracefully on failure.
  const [videos, posts] = await Promise.all([
    findYouTubeCards(db, { terms, intent, fetchImpl }).catch(() => []),
    discoveryPostCards(db, { terms, intent }).catch(() => []),
  ]);
  const verseCards = verses.map((v) => ({
    type: 'verse',
    title: v.reference,
    text: v.text,
    url: null,
    media_url: null,
    platform: 'bible',
    category: intent,
    thumbnail: null,
    author: 'KJV',
    date: null,
  }));

  const seen = new Set();
  const cards = [
    ...verseCards,
    ...videos,
    ...posts,
    ...spotifyCards({ terms, intent }),
    ...bookCards({ terms, intent }),
  ].filter((card) => {
    if (isBlockedText(card.title, card.text, card.author)) return false;
    const key = card.url || `${card.type}:${card.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  await maybeAiAnswer(); // structured for a future AI key; guided for now

  // Optional private Faith Chat history: only when a name is given.
  // Stored in faith_chat_messages, never listed by any public route,
  // never searched, never mirrored. Blocked questions are not stored
  // (handled above). Storage failure never fails the answer.
  if (name && db && db.createFaithChatMessage) {
    const nameKey = String(name).trim().toLowerCase().replace(/\s+/g, ' ');
    try {
      await db.createFaithChatMessage({
        name, name_key: nameKey, user_id: user_id || null, role: 'user', text: question,
        language: lang, topic: intent,
      });
      await db.createFaithChatMessage({
        name, name_key: nameKey, user_id: user_id || null, role: 'assistant', text: encouragement,
        language: lang, topic: intent,
      });
    } catch { /* private history is best-effort */ }
  }

  return {
    blocked: false,
    language: lang,
    intent,
    topic: intent,
    message: encouragement,
    answer: encouragement,
    encouragement,
    verses,
    verse: verses[0] || null,
    prayer,
    prayer_suggestion: prayer,
    cards,
    suggestions: suggestions(lang, topic),
    assistant: { mode: 'guided', ai_configured: Boolean(process.env.ASSISTANT_AI_API_KEY) },
  };
}

module.exports = {
  LANGUAGES,
  INTENTS,
  TOPICS,
  REFUSAL,
  queryTerms,
  scoreMatch,
  isBlockedText,
  detectLanguage,
  detectIntent,
  detectTopic,
  isFollowUp,
  suggestions,
  searchPlatform,
  searchEverything,
  searchSuggestions,
  isSearchBlockedText,
  SEARCH_BLOCKLIST,
  SEARCH_REFUSAL,
  findYouTubeCards,
  bookCards,
  spotifyCards,
  discoveryPostCards,
  answerQuestion,
  _clearRssCache: () => rssCache.clear(),
};
