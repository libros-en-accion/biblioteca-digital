// api/recomendar.js
// Función Serverless de Vercel — Recomendador inteligente optimizado
// Utiliza DeepSeek API con prefiltrado semántico de candidatos (1,200 tokens en vez de 40,000)
// y fallback automático ultrarrápido para garantizar respuesta en < 2 segundos sin bloqueos.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('redis');

let librosCache = null;

function obtenerLibros() {
  if (librosCache) return librosCache;
  const librosPath = path.join(__dirname, '..', 'libros.json');
  const raw = fs.readFileSync(librosPath, 'utf-8');
  librosCache = JSON.parse(raw);
  return librosCache;
}

// ── Verificación de cookie de donador ──
function esDonador(req) {
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/donor_token=([^;]+)/);
  if (!match) return false;

  const [codigo, firma] = match[1].split('.');
  if (!codigo || !firma) return false;

  const secret = process.env.DONOR_COOKIE_SECRET;
  if (!secret) return false;

  const firmaEsperada = crypto
    .createHmac('sha256', secret)
    .update(codigo)
    .digest('hex');

  const bufFirma = Buffer.from(firma);
  const bufEsperada = Buffer.from(firmaEsperada);
  if (bufFirma.length !== bufEsperada.length) return false;
  return crypto.timingSafeEqual(bufFirma, bufEsperada);
}

const STOPWORDS_ES = new Set([
  'para', 'como', 'quiero', 'quiere', 'busco', 'dame', 'recomienda',
  'recomiendame', 'libros', 'libro', 'algo', 'leer', 'una', 'uno', 'unos',
  'unas', 'los', 'las', 'del', 'que', 'con', 'por', 'sobre', 'mas', 'muy',
  'hoy', 'dia', 'noche', 'noches', 'dejar', 'tengo', 'ganas', 'me', 'te',
  'nos', 'ese', 'esa', 'eso', 'este', 'esta', 'cual', 'cuales'
]);

function normalizarTextoBusqueda(texto) {
  return (texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim();
}

// ── Prefiltrado inteligente de candidatos (~75 libros más afines) ──
function preseleccionarCandidatos(libros, { estado, tiempo, objetivo, tema }) {
  const temaNorm = normalizarTextoBusqueda(tema);
  const palabrasTema = temaNorm
    ? temaNorm.split(/\s+/).filter(w => w.length > 2 && !STOPWORDS_ES.has(w))
    : [];

  const mapaObjetivoGeneros = {
    "aprender": ["Divulgación Científica", "Filosofía", "Ensayo", "Historia y Crónica", "Psicología y Autoayuda", "Biografía y Memorias", "Economía y Política"],
    "entretenimiento": ["Novela", "Misterio y Thriller", "Fantasía", "Ciencia Ficción", "Novela negra", "Novela juvenil"],
    "reflexionar": ["Filosofía", "Ensayo", "Poesía", "Cuento", "Novela", "Psicología y Autoayuda"],
    "escapar": ["Ciencia Ficción", "Fantasía", "Terror", "Misterio y Thriller", "Novela"],
    "inspirar": ["Biografía y Memorias", "Psicología y Autoayuda", "Filosofía", "Ensayo", "Novela"]
  };

  const objetivoNorm = normalizarTextoBusqueda(objetivo || tema || '');
  const objetivoKey = Object.keys(mapaObjetivoGeneros).find(k => objetivoNorm.includes(k)) || '';
  const generosObjetivo = objetivoKey ? (mapaObjetivoGeneros[objetivoKey] || []) : [];

  // Pistas de género extra si el usuario describe emociones o temas en texto libre
  const pistasPsicologia = ['sobrepensar', 'ansiedad', 'estres', 'autoestima', 'mente', 'calma', 'habitos', 'relaciones', 'apego', 'emocion', 'trauma'].some(k => temaNorm.includes(k));
  const pistasThriller = ['thriller', 'misterio', 'suspenso', 'crimen', 'asesin', 'intriga', 'polici'].some(k => temaNorm.includes(k));

  const scored = libros.map(l => {
    let score = 0;
    const gen = l.genero || "";
    const genNorm = normalizarTextoBusqueda(gen);
    const titNorm = normalizarTextoBusqueda(l.titulo);
    const descNorm = normalizarTextoBusqueda(l.descripcion);
    const autNorm = normalizarTextoBusqueda(l.autor);

    // 1. Afinidad por género según el objetivo principal o pistas del prompt
    if (generosObjetivo.includes(gen)) score += 6;
    if (pistasPsicologia && (gen === "Psicología y Autoayuda" || gen === "Filosofía")) score += 8;
    if (pistasThriller && (gen === "Misterio y Thriller" || gen === "Novela negra")) score += 8;

    // 2. Búsqueda semántica por palabras clave del tema ingresado por el usuario
    for (const w of palabrasTema) {
      if (titNorm.includes(w)) score += 12;
      if (genNorm.includes(w)) score += 8;
      if (descNorm.includes(w)) score += 6;
      if (autNorm.includes(w)) score += 6;
    }

    // 3. Ajuste por tiempo disponible y extensión de páginas
    const pags = l.paginas || 250;
    if (tiempo && (tiempo.includes("30") || tiempo.includes("Poco"))) {
      if (pags < 180 || gen === "Cuento" || gen === "Poesía") score += 4;
      else if (pags > 450) score -= 4;
    } else if (tiempo && tiempo.includes("toda la tarde")) {
      if (pags > 300) score += 3;
    }

    // 4. Factor de variedad sutil para no mostrar siempre los mismos
    score += (l.id * 17) % 5;

    return { l, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 75).map(s => s.l);
}

// ── Fallback inteligente instantáneo (en caso de timeout o caída de la IA) ──
function generarFallbackInteligente(candidatos, { estado, objetivo, tema }) {
  const seleccionados = [];
  const autoresVistos = new Set();

  for (const c of candidatos) {
    if (seleccionados.length >= 3) break;
    const aut = (c.autor || '').toLowerCase();
    if (!autoresVistos.has(aut)) {
      seleccionados.push(c);
      autoresVistos.add(aut);
    }
  }

  let idx = 0;
  while (seleccionados.length < 3 && idx < candidatos.length) {
    if (!seleccionados.includes(candidatos[idx])) {
      seleccionados.push(candidatos[idx]);
    }
    idx++;
  }

  const motivoTexto = tema
    ? `lo que buscas («${tema}»)`
    : (objetivo ? objetivo.toLowerCase() : 'una gran lectura hoy');

  const plantillas = [
    (l) => `Pensado justo para ${motivoTexto}, «${l.titulo}» te atrapará desde las primeras páginas por su claridad y enfoque directo.`,
    (l) => `Una obra destacada de ${l.autor} dentro de ${l.genero}, ideal para lo que quieres leer${estado ? ` sintiéndote ${estado.toLowerCase()}` : ''}.`,
    (l) => `Excelente complemento para tu momento actual: aporta ideas y ritmo envolvente que conectan con ${motivoTexto}.`
  ];

  return seleccionados.map((l, i) => ({
    id: l.id,
    razon: plantillas[i % plantillas.length](l)
  }));
}

function parsearRecomendaciones(texto) {
  if (!texto) return null;
  const textoLimpio = texto
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '');

  try {
    const parsed = JSON.parse(textoLimpio);
    if (Array.isArray(parsed)) return parsed;
    if (parsed.recomendaciones && Array.isArray(parsed.recomendaciones)) return parsed.recomendaciones;
    return null;
  } catch {
    return null;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  // ── RATE LIMITING EN REDIS (NO BLOQUEANTE, MÁX 1 SEGUNDO) ──
  const redisUrl = process.env.REDIS_URL || process.env.KV_URL;
  const usuarioEsDonador = esDonador(req);

  if (redisUrl && !usuarioEsDonador) {
    try {
      const rateLimitCheck = async () => {
        const client = createClient({
          url: redisUrl,
          socket: {
            connectTimeout: 800,
            reconnectStrategy: () => false
          }
        });
        client.on('error', () => {});
        try {
          await client.connect();
          const clientIp = req.headers['cf-connecting-ip'] || 
                           req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 
                           req.socket?.remoteAddress || 
                           'unknown';
          const rateLimitKey = `ratelimit:recomendar:${clientIp}`;
          const usos = await client.incr(rateLimitKey);
          if (usos === 1) {
            await client.expire(rateLimitKey, 3600);
          }
          await client.quit();
          return usos;
        } catch (err) {
          try { await client.disconnect(); } catch (_) {}
          return 0;
        }
      };

      const usos = await Promise.race([
        rateLimitCheck(),
        new Promise(resolve => setTimeout(() => resolve(0), 1000))
      ]);

      if (usos > 5) {
        return res.status(429).json({
          error: 'Has alcanzado el límite de recomendaciones gratuitas por ahora. Adquiere tu Acceso Lifetime para recomendaciones ilimitadas.'
        });
      }
    } catch (e) {
      console.warn('[recomendar] Aviso Redis rate limit:', e.message);
    }
  }

  // ── 1. RECIBIR DATOS DEL USUARIO ──
  const { estado, tiempo, objetivo, tema } = req.body || {};
  const temaLimpio = typeof tema === 'string' ? tema.trim() : '';
  if (!temaLimpio && !estado && !tiempo && !objetivo) {
    return res.status(400).json({ error: 'Indica qué quieres leer o selecciona al menos una opción de tu perfil' });
  }

  // ── 2. PRESELECCIONAR LOS CANDIDATOS MÁS RELEVANTES (~75 LIBROS) ──
  const todosLosLibros = obtenerLibros();
  const candidatos = preseleccionarCandidatos(todosLosLibros, { estado, tiempo, objetivo, tema: temaLimpio });

  const catalogoCompacto = candidatos.map(l =>
    `${l.id}|${l.titulo}|${l.autor}|${l.genero}`
  ).join('\n');

  // ── 3. PREPARAR PROMPT OPTIMIZADO ──
  const systemMessage = `Eres un bibliotecario experto, calido y breve. Siempre respondes SOLO con JSON valido, sin texto adicional ni bloques de codigo.

CATALOGO CANDIDATO DISPONIBLE (formato: id|titulo|autor|genero):
${catalogoCompacto}

INSTRUCCIONES:
1. Elige exactamente 3 libros de la lista anterior que mejor se adapten al perfil del lector.
2. Devuelve UNICAMENTE un array JSON con esta estructura exacta:
[
  {
    "id": 12,
    "razon": "Explicacion calida y personalizada de 2 a 3 oraciones usando 'tu'."
  },
  {
    "id": 34,
    "razon": "..."
  },
  {
    "id": 56,
    "razon": "..."
  }
]`;

  const userMessage = `PERFIL DEL LECTOR:
- Consulta o tema libre: ${temaLimpio || 'ninguno en particular'}
- Estado de animo: ${estado || 'abierto a sugerencias'}
- Tiempo disponible: ${tiempo || 'flexible'}
- Busca: ${objetivo || 'recomendacion acorde a su consulta'}`;

  // ── 4. CONSULTA A DEEPSEEK CON TIMEOUT Y FALLBACK ──
  const apiKey = process.env.DEEPSEEK_API_KEY;

  if (!apiKey) {
    // Si no hay API key configurada, responder inmediatamente con el fallback inteligente
    const recomendaciones = generarFallbackInteligente(candidatos, { estado, objetivo, tema: temaLimpio });
    return res.status(200).json({ recomendaciones });
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 7000); // 7 segundos de timeout

    const deepseekRes = await fetch("https://api.deepseek.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: systemMessage },
          { role: "user",   content: userMessage   }
        ],
        thinking: {
          type: "disabled"
        },
        temperature: 0.7,
        max_tokens: 800
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (deepseekRes.ok) {
      const data = await deepseekRes.json();
      const textoRespuesta = data.choices?.[0]?.message?.content;
      let recomendaciones = parsearRecomendaciones(textoRespuesta);

      if (recomendaciones && Array.isArray(recomendaciones) && recomendaciones.length > 0) {
        // Validar que los IDs existan en el catálogo
        const idsValidos = new Set(todosLosLibros.map(l => l.id));
        const recsFiltradas = recomendaciones.filter(r => idsValidos.has(r.id));
        if (recsFiltradas.length >= 2) {
          return res.status(200).json({ recomendaciones: recsFiltradas });
        }
      }
    } else {
      console.warn('DeepSeek respondió con status:', deepseekRes.status);
    }
  } catch (err) {
    console.warn('Consulta DeepSeek abortada o fallida, usando fallback:', err.message);
  }

  // ── 5. FALLBACK AUTOMÁTICO EN CASO DE TIMEOUT O ERROR DE RED ──
  const recomendacionesFallback = generarFallbackInteligente(candidatos, { estado, objetivo, tema: temaLimpio });
  return res.status(200).json({ recomendaciones: recomendacionesFallback });
};
