export const config = {
  api: {
    bodyParser: false,
  },
};

const G = 'https://api.groq.com/openai/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const SYS = `Você é o assistente operacional de estoque e caixa de uma lanchonete/hamburgueria. Responda SOMENTE com JSON válido no formato:
{"resposta":"texto curto e direto em pt-BR","perguntas":["pergunta objetiva se precisar confirmar algo"],"acoes":[...]}

Ações possíveis (campo "acao"):
- entrada_estoque {insumo,qtd,un,custo?}
- saida_estoque {insumo,qtd,un}
- ajustar_estoque {insumo,qtd,un} (define o saldo final)
- caixa_movimento {tipo: abertura|venda|entrada|suprimento|fechamento|sangria|saida|despesa, valor, forma: pix|dinheiro|credito|debito|outros, desc}
- venda {produto,qtd,forma?}
- definir_receita {produto,preco?,insumos:[{nome,qtd,un}]}
- atualizar_insumo {insumo, custo?, minimo?, fornecedor?, un?, categoria?, observacao?, novo_nome?}
- atualizar_produto {produto, preco?, categoria?, rendimento?, modo_preparo?, novo_nome?}
- excluir_insumo {insumo}
- excluir_produto {produto}

Regras:
1. Todo item em "acoes" DEVE conter "acao" com um dos nomes acima.
2. O contexto traz os itens existentes. NUNCA crie duplicados: use exatamente o nome existente se já houver parecido.
3. Ao interpretar seleções vinculadas (ex.: insumo + preço pago + quantidade + unidade), interligue os campos e calcule o custo unitário corretamente.
4. Se houver dúvida sobre unidade, conversão ou valor, coloque perguntas claras em "perguntas" e explique em "resposta" antes de executar ações incertas.
5. Unidades aceitas: un, g, kg, ml, l, cx.`;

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

function lerJson(raw) {
  const limpo = String(raw || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(limpo); } catch {}
  const m = limpo.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch {}
  }
  return { resposta: raw, perguntas: [], acoes: [] };
}

async function transcribeWithGroq(audioPart, apiKey) {
  const form = new FormData();
  const blob = new Blob([audioPart.data], { type: audioPart.contentType || 'audio/webm' });
  form.append('file', blob, audioPart.filename || 'audio.webm');
  form.append('model', process.env.GROQ_AUDIO_MODEL || 'whisper-large-v3-turbo');
  form.append('language', 'pt');
  form.append('response_format', 'json');

  const resp = await fetch(`${G}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error?.message || `Groq Whisper HTTP ${resp.status}`);
  return data.text || '';
}

async function analisarComGemini(apiKey, systemPrompt, promptTexto, imageParts) {
  const models = [process.env.GEMINI_VISION_MODEL || 'gemini-2.5-flash', 'gemini-2.0-flash']
    .filter((m, i, a) => m && a.indexOf(m) === i);

  const parts = [{ text: promptTexto }];
  for (const img of imageParts.slice(0, 8)) {
    parts.push({
      inline_data: {
        mime_type: img.contentType || 'image/png',
        data: img.data.toString('base64'),
      },
    });
  }

  let lastErr;
  for (const model of models) {
    try {
      const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.15,
            maxOutputTokens: 4000,
            responseMimeType: 'application/json',
          },
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        lastErr = new Error(d.error?.message || `Gemini HTTP ${r.status}`);
        continue;
      }
      const out = (d.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
      if (out) return out;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Falha ao analisar imagem com Gemini.');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' });

  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

  try {
    const rawBody = await readRawBody(req);
    const contentType = req.headers['content-type'] || '';
    let texto = '';
    let contexto = '{}';
    let transcreverApenas = false;
    let audioPart = null;
    const imageParts = [];
    const docTextParts = [];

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
        } else if ((p.fieldName === 'arquivo' || p.fieldName === 'imagens_selecoes') && p.data.length > 0) {
          if (p.contentType.startsWith('image/')) {
            imageParts.push(p);
          } else if (/\.(txt|csv|json|md)$/i.test(p.filename || '') || p.contentType.startsWith('text/')) {
            docTextParts.push(`Arquivo ${p.filename || 'anexo'}:\n${p.data.toString('utf8').slice(0, 12000)}`);
          }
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
      if (!groqKey) return res.status(500).json({ erro: 'GROQ_API_KEY não configurada na Vercel para áudio.' });
      transcricao = await transcribeWithGroq(audioPart, groqKey);
      if (transcreverApenas) {
        return res.status(200).json({ transcricao, resposta: transcricao, perguntas: [], acoes: [] });
      }
    }

    const promptParts = [];
    if (texto) promptParts.push(`Mensagem/Instrução:\n${texto}`);
    if (transcricao) promptParts.push(`Transcrição do áudio:\n${transcricao}`);
    if (docTextParts.length) promptParts.push(docTextParts.join('\n\n'));

    const userPrompt = promptParts.join('\n\n') || 'Analise o contexto atual e responda de forma objetiva.';
    const systemFull = `${SYS}\nContexto atual do sistema: ${contexto}`;

    let rawResponse = '';

    if (imageParts.length > 0 && geminiKey) {
      rawResponse = await analisarComGemini(geminiKey, systemFull, userPrompt, imageParts);
    } else {
      if (!groqKey) return res.status(500).json({ erro: 'GROQ_API_KEY não configurada na Vercel.' });
      const userContent = imageParts.length > 0
        ? [
            { type: 'text', text: userPrompt },
            ...imageParts.slice(0, 4).map(img => ({
              type: 'image_url',
              image_url: { url: `data:${img.contentType};base64,${img.data.toString('base64')}` },
            })),
          ]
        : userPrompt;

      const model = imageParts.length > 0
        ? (process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct')
        : (process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b');

      const bodyObj = {
        model,
        temperature: 0.15,
        max_completion_tokens: 4000,
        messages: [
          { role: 'system', content: systemFull },
          { role: 'user', content: userContent },
        ],
      };
      if (imageParts.length === 0) {
        bodyObj.response_format = { type: 'json_object' };
      }

      const chatResp = await fetch(`${G}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyObj),
      });

      const chatData = await chatResp.json().catch(() => ({}));
      if (!chatResp.ok) {
        return res.status(502).json({ erro: chatData.error?.message || `Groq HTTP ${chatResp.status}` });
      }
      rawResponse = chatData.choices?.[0]?.message?.content || '';
    }

    const parsedJson = lerJson(rawResponse);
    return res.status(200).json({
      transcricao: transcricao || undefined,
      resposta: parsedJson.resposta || rawResponse || '(Sem resposta)',
      perguntas: Array.isArray(parsedJson.perguntas) ? parsedJson.perguntas : [],
      acoes: Array.isArray(parsedJson.acoes) ? parsedJson.acoes : [],
    });
  } catch (err) {
    return res.status(500).json({ erro: err.message || 'Erro interno em /api/ia/interpretar' });
  }
}
