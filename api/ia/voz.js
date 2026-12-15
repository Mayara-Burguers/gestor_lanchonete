export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const texto = String(body.texto || '').trim().slice(0, 1200);
    if (!texto) return res.status(400).json({ erro: 'Texto vazio' });

    const voice = process.env.TTS_FEMALE_VOICE || 'pt-BR-FranciscaNeural';

    // Usa serviço TTS público compatível com vozes neurais femininas em pt-BR
    const endpoints = [
      `https://api.streamelements.com/kappa/v2/speech?voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(texto)}`,
      `https://api.streamelements.com/kappa/v2/speech?voice=pt-BR-ThalitaNeural&text=${encodeURIComponent(texto)}`,
    ];

    for (const url of endpoints) {
      const r = await fetch(url);
      if (r.ok) {
        const ct = r.headers.get('content-type') || 'audio/mpeg';
        if (ct.includes('audio')) {
          const buf = Buffer.from(await r.arrayBuffer());
          res.setHeader('Content-Type', ct);
          res.setHeader('Cache-Control', 'no-store');
          return res.status(200).send(buf);
        }
      }
    }

    return res.status(503).json({ erro: 'Voz neural indisponível no momento' });
  } catch (err) {
    return res.status(500).json({ erro: err.message || 'Erro ao gerar voz' });
  }
}
