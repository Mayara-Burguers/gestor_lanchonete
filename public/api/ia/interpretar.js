    export const config = {
  api: {
    bodyParser: false,
  },
};

function parseMultipart(buffer, boundary) {
  const parts = [];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  let pos = buffer.indexOf(boundaryBuf);

  while (pos !== -1) {
    const start = pos + boundaryBuf.length;
    if (buffer.slice(start, start + 2).equals(Buffer.from('--'))) break;

    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), start);
    if (headerEnd === -1) break;

    const headersStr = buffer.slice(start, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextBoundary = buffer.indexOf(boundaryBuf, bodyStart);
    if (nextBoundary === -1) break;

    let bodyEnd = nextBoundary;
    if (buffer.slice(bodyEnd - 2, bodyEnd).equals(Buffer.from('\r\n'))) {
      bodyEnd -= 2;
    }

    const body = buffer.slice(bodyStart, bodyEnd);
    const nameMatch = headersStr.match(/name="([^"]+)"/i);
    const filenameMatch = headersStr.match(/filename="([^"]*)"/i);
    const ctMatch = headersStr.match(/Content-Type:\s*([^\r\n]+)/i);

    if (nameMatch) {
      parts.push({
        fieldName: nameMatch[1],
        filename: filenameMatch ? filenameMatch[1] : null,
        contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
        data: body,
      });
    }

    pos = nextBoundary;
  }

  return parts;
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function transcribeWithGroq(audioPart, apiKey) {
  const form = new FormData();
  const blob = new Blob([audioPart.data], { type: audioPart.contentType || 'audio/webm' });
  form.append('file', blob, audioPart.filename || 'audio.webm');
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'pt');

  const resp = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  });

  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.error?.message || `Groq Whisper HTTP ${resp.status}`);
  }
  return data.text || '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ erro: 'Método não permitido' });
  }

  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) {
    return res.status(500).json({ erro: 'GROQ_API_KEY não configurada na Vercel.' });
  }

  try {
    const rawBody = await readRawBody(req);
    const contentType = req.headers['content-type'] || '';
    let texto = '';
    let contexto = '';
    let transcreverApenas = false;
    let audioPart = null;
    const imageParts = [];

    if (contentType.includes('multipart/form-data')) {
      const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
      const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]).trim() : '';
      const parts = boundary ? parseMultipart(rawBody, boundary) : [];

      for (const p of parts) {
        if (p.fieldName === 'texto') texto = p.data.toString('utf8');
        else if (p.fieldName === 'contexto') contexto = p.data.toString('utf8');
        else if (p.fieldName === 'transcrever_apenas' && p.data.toString('utf8') === '1') {
          transcreverApenas = true;
        } else if (p.fieldName === 'audio' && p.data.length > 0) {
          audioPart = p;
        } else if (
          (p.fieldName === 'arquivo' || p.fieldName === 'imagens_selecoes') &&
          p.data.length > 0 &&
          p.contentType.startsWith('image/')
        ) {
          imageParts.push(p);
        }
      }
    } else if (rawBody.length > 0) {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      texto = parsed.texto || '';
      contexto = typeof parsed.contexto === 'string' ? parsed.contexto : JSON.stringify(parsed.contexto || {});
      transcreverApenas = Boolean(parsed.transcrever_apenas);
    }

    let transcricao = '';
    if (audioPart) {
      transcricao = await transcribeWithGroq(audioPart, groqKey);
      if (transcreverApenas) {
        return res.status(200).json({
          transcricao,
          resposta: transcricao,
          perguntas: [],
          acoes: [],
        });
      }
    }

    const promptParts = [];
    if (texto) promptParts.push(`Mensagem do usuário:\n${texto}`);
    if (transcricao) promptParts.push(`Transcrição do áudio:\n${transcricao}`);
    if (contexto) promptParts.push(`Contexto atual do sistema:\n${contexto}`);

    const userContent = [];
    const finalText =
      promptParts.join('\n\n') ||
      'Responda de forma clara e objetiva em português do Brasil sobre gestão de estoque e caixa.';

    if (imageParts.length > 0) {
      userContent.push({ type: 'text', text: finalText });
      for (const img of imageParts.slice(0, 4)) {
        const b64 = img.data.toString('base64');
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:${img.contentType};base64,${b64}` },
        });
      }
    }

    const model = imageParts.length > 0
      ? (process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct')
      : (process.env.GROQ_CHAT_MODEL || 'llama-3.3-70b-versatile');

    const chatResp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        messages: [
          {
            role: 'system',
            content:
              'Você é um assistente operacional de gestão de estoque, fichas técnicas e caixa. Responda sempre em português do Brasil, de forma clara, prática e direta.',
          },
          {
            role: 'user',
            content: imageParts.length > 0 ? userContent : finalText,
          },
        ],
      }),
    });

    const chatData = await chatResp.json();
    if (!chatResp.ok) {
      return res.status(502).json({
        erro: chatData.error?.message || `Erro na API da Groq (HTTP ${chatResp.status})`,
      });
    }

    const resposta = chatData.choices?.[0]?.message?.content || '(Sem resposta)';

    return res.status(200).json({
      transcricao: transcricao || undefined,
      resposta,
      perguntas: [],
      acoes: [],
    });
  } catch (err) {
    return res.status(500).json({
      erro: err.message || 'Erro interno ao processar /api/ia/interpretar',
    });
  }
}
