require('dotenv').config();
require('dotenv').config({ path: '.env.local', override: true });
const express = require('express'), cors = require('cors'), multer = require('multer');
const path = require('path'), XLSX = require('xlsx');
let pdf; try { pdf = require('pdf-parse'); } catch {}

const E = process.env, G = 'https://api.groq.com/openai/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const M = {
  chat: E.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b',
  vision: E.GEMINI_VISION_MODEL || E.GROQ_VISION_MODEL || 'gemini-2.5-flash',
  audio: E.GROQ_AUDIO_MODEL || 'whisper-large-v3-turbo',
};
M.file = E.GROQ_FILE_MODEL || M.chat;

const app = express();
const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
app.use(cors(), express.json({ limit: '4mb' }), express.static(path.join(__dirname, 'public')));

const fail = (res, e, c = 500) => {
  console.error('Erro:', e.message || e);
  res.status(c).json({ erro: e.message || String(e) });
};

async function groq(p, body) {
  if (!E.GROQ_API_KEY) throw new Error('GROQ_API_KEY ausente no arquivo .env');
  const headers = { Authorization: 'Bearer ' + E.GROQ_API_KEY };
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  const r = await fetch(G + p, { method: 'POST', headers, body });
  const d = await r.json().catch(() => ({}));
  if (r.status === 429) {
    const m = (d.error?.message || '').match(/try again in (?:(\d+)m)?\s*([\d.]+)s/i);
    const e = new Error(d.error?.message || 'Limite de uso da Groq atingido');
    e.limite = true;
    e.espera = m ? Math.min((+m[1] || 0) * 60 + +m[2], 65) : 8;
    throw e;
  }
  if (!r.ok) throw new Error(d.error?.message || 'Groq respondeu ' + r.status);
  return d;
}

const INDISPONIVEL = /does not exist|do not have access|decommission|model_not_found|not found/i;
const FALLBACK_TEXTO = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile'];
const FALLBACK_GEMINI = ['gemini-2.5-flash', 'gemini-2.0-flash'];

async function geminiVisao(model, systemPrompt, historico, promptTexto, mimeType, buffer) {
  const apiKey = E.GEMINI_API_KEY || E.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY ausente no arquivo .env. Crie uma chave gratuita no Google AI Studio e adicione GEMINI_API_KEY=...');
  }

  const lista = [model, ...FALLBACK_GEMINI].filter((m, i, a) => m && a.indexOf(m) === i);
  const contents = [];

  for (const h of (historico || [])) {
    contents.push({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content }]
    });
  }

  contents.push({
    role: 'user',
    parts: [
      { text: promptTexto },
      {
        inline_data: {
          mime_type: mimeType || 'image/png',
          data: buffer.toString('base64')
        }
      }
    ]
  });

  let ultimo;
  for (const m of lista) {
    try {
      const url = `${GEMINI_BASE}/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 4000,
            responseMimeType: 'application/json'
          }
        })
      });
      const d = await r.json().catch(() => ({}));
      if (r.status === 429) {
        ultimo = new Error(d.error?.message || 'Limite de uso da Gemini API atingido.');
        continue;
      }
      if (!r.ok) {
        const msg = d.error?.message || ('Gemini respondeu ' + r.status);
        ultimo = new Error(msg);
        if (INDISPONIVEL.test(msg)) continue;
        throw ultimo;
      }
      const textoSaida = (d.candidates?.[0]?.content?.parts || [])
        .map(p => p.text || '')
        .join('')
        .trim();
      if (!textoSaida) throw new Error('A Gemini não devolveu conteúdo para esta imagem.');
      return textoSaida;
    } catch (e) {
      ultimo = e;
      if (INDISPONIVEL.test(e.message) || /429|quota|limit/i.test(e.message)) continue;
      throw e;
    }
  }
  throw new Error('Falha ao analisar imagem com a Gemini: ' + (ultimo?.message || 'nenhum modelo disponível'));
}

async function tentar(model, messages) {
  const base = { model, temperature: 0.1, max_completion_tokens: 4000, messages };
  if (/gpt-oss/i.test(model)) base.reasoning_effort = 'low';
  try {
    return await groq('/chat/completions', JSON.stringify({ ...base, response_format: { type: 'json_object' } }));
  } catch (e) {
    if (!/json|failed_generation/i.test(e.message)) throw e;
    return groq('/chat/completions', JSON.stringify(base));
  }
}

async function completar(model, messages) {
  const lista = [model, ...FALLBACK_TEXTO].filter((m, i, a) => a.indexOf(m) === i);
  let ultimo;
  for (let rodada = 0; rodada < 3; rodada++) {
    let espera = 0;
    for (const m of lista) {
      try { return await tentar(m, messages); }
      catch (e) {
        ultimo = e;
        if (e.limite) {
          espera = Math.max(espera, e.espera);
          console.warn(`Limite de uso em ${m}, tentando outro modelo...`);
          continue;
        }
        if (INDISPONIVEL.test(e.message)) continue;
        throw e;
      }
    }
    if (!espera) break;
    console.warn(`Todos os modelos no limite; aguardando ${espera}s...`);
    await new Promise(ok => setTimeout(ok, (espera + 1) * 1000));
  }
  if (ultimo?.limite) {
    throw new Error('Limite de uso da Groq atingido. Aguarde um minuto e tente novamente ou selecione uma área menor.');
  }
  throw new Error('Nenhum modelo da Groq está disponível para a sua chave. Último erro: ' + (ultimo?.message || ''));
}

async function transcrever(f) {
  const fd = new FormData();
  fd.append('file', new Blob([f.buffer], { type: f.mimetype }), f.originalname || 'audio.webm');
  fd.append('model', M.audio);
  fd.append('language', 'pt');
  fd.append('response_format', 'json');
  return (await groq('/audio/transcriptions', fd)).text || '';
}

async function lerDoc(f) {
  const n = (f.originalname || '').toLowerCase();
  if (/\.(xlsx|xls|xlsm|ods)$/.test(n)) {
    const w = XLSX.read(f.buffer, { type: 'buffer' });
    return w.SheetNames.map(s => `# ${s}\n` + XLSX.utils.sheet_to_csv(w.Sheets[s])).join('\n');
  }
  if (n.endsWith('.docx')) return (await require('mammoth').extractRawText({ buffer: f.buffer })).value;
  if (n.endsWith('.pdf')) {
    if (!pdf) throw new Error('Dependência pdf-parse não instalada. Rode npm install.');
    const d = await pdf(f.buffer);
    if (!d.text.trim()) throw new Error('Este PDF não tem texto selecionável (é uma imagem). Envie como foto ou converta para planilha.');
    return d.text;
  }
  return f.buffer.toString('utf8');
}

const SYS = `Você é o assistente de estoque e caixa de um restaurante. Responda SOMENTE com JSON válido no formato:
{"resposta":"texto curto em pt-BR","perguntas":["pergunta objetiva se precisar confirmar algo"],"acoes":[...]}

Ações possíveis (campo "acao"):
- entrada_estoque {insumo,qtd,un,custo?}
- saida_estoque {insumo,qtd,un}
- ajustar_estoque {insumo,qtd,un} (define o saldo final)
- caixa_movimento {tipo: abertura|venda|entrada|suprimento|fechamento|sangria|saida|despesa, valor, forma: pix|dinheiro|credito|debito|outros, desc}
- venda {produto,qtd,forma?}
- propor_produto {nome,preco?,insumos:[{nome,qtd,un}]}
- confirmar_produto {}
- definir_receita {produto,preco?,insumos:[{nome,qtd,un}]}
- modificar_em_cascata {de,para,fator?}
- atualizar_insumo {insumo, custo?, minimo?, fornecedor?, un?, embalagem?, fator?, novo_nome?}
- atualizar_produto {produto, preco?, novo_nome?}
- excluir_insumo {insumo}
- excluir_produto {produto}

Regras essenciais:
1. Todo item em "acoes" DEVE conter "acao" com um dos nomes acima.
2. O contexto traz o que já existe ("nome|unidade|saldo|custo"). NUNCA crie duplicados: se já existir insumo ou produto igual ou parecido (singular/plural, maiúsculas, acentos), use exatamente o nome existente.
3. Quando o usuário fornecer seleções vinculadas (ex.: insumo, custo unitário, unidade usada, unidade comprada, quantidade comprada por linha ou por seleção ligada), interligue os campos corretamente e converta/registre o custo na unidade padrão do insumo quando aplicável (ou explique claramente como calculou).
4. Se houver dúvida sobre unidade, conversão (ex.: preço pago na embalagem vs custo unitário de uso), valor, quantidade ou correspondência de linhas, NÃO chute às cegas: coloque perguntas claras em "perguntas" e explique o que precisa de confirmação em "resposta", mantendo em "acoes" apenas o que estiver suficientemente claro (ou deixe "acoes" vazio se precisar confirmar antes de alterar).
5. Unidades aceitas: un, g, kg, ml, l, cx. Seja claro, direto e breve.`;

app.get('/api/health', (q, s) => s.json({
  ok: true,
  groq: { chave: !!E.GROQ_API_KEY, ...M },
  gemini: { chave: !!(E.GEMINI_API_KEY || E.GOOGLE_API_KEY), modelo: M.vision },
  brendi: { url: !!E.BRENDI_API_URL, credenciais: !!(E.BRENDI_TOKEN || (E.BRENDI_CLIENT_ID && E.BRENDI_CLIENT_SECRET)) },
}));

app.post('/api/ia/transcrever', up.single('audio'), async (req, res) => {
  try {
    if (!req.file) return fail(res, new Error('Nenhum áudio enviado'), 400);
    res.json({ texto: await transcrever(req.file) });
  } catch (e) { fail(res, e); }
});

function dividir(t, max) {
  const out = []; let cur = '';
  for (const l of t.split('\n')) {
    if (cur.length + l.length + 1 > max && cur) { out.push(cur); cur = ''; }
    cur += l.slice(0, max) + '\n';
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function lerJson(raw) {
  const limpo = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(limpo); } catch {}
  const m = limpo.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch {}
  }
  return { resposta: raw, perguntas: [], acoes: [] };
}

app.post('/api/ia/ler', up.single('arquivo'), async (req, res) => {
  try {
    const f = req.file;
    if (!f) return fail(res, new Error('Nenhum arquivo enviado'), 400);
    const n = (f.originalname || '').toLowerCase();
    let abas;
    if (/\.(xlsx|xls|xlsm|ods|csv)$/.test(n)) {
      const w = XLSX.read(f.buffer, { type: 'buffer' });
      abas = w.SheetNames.map(nome => ({
        nome,
        linhas: XLSX.utils.sheet_to_json(w.Sheets[nome], { header: 1, defval: '', blankrows: false })
          .slice(0, 3000)
          .map(r => r.map(c => String(c))),
      }));
    } else {
      const t = await lerDoc(f);
      abas = [{
        nome: f.originalname,
        linhas: t.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 3000).map(l => [l]),
      }];
    }
    res.json({ nome: f.originalname, abas });
  } catch (e) { fail(res, e); }
});

app.post('/api/ia/interpretar', up.fields([{ name: 'arquivo', maxCount: 1 }, { name: 'audio', maxCount: 1 }]), async (req, res) => {
  try {
    const f = req.files?.arquivo?.[0] || req.files?.audio?.[0];
    let texto = req.body.texto || '', model = M.chat, isImage = false, partes, cortado = false;
    const hist = (() => {
      try {
        return JSON.parse(req.body.historico || '[]')
          .filter(h => h && typeof h.content === 'string' && /^(user|assistant)$/.test(h.role))
          .slice(-8);
      } catch { return []; }
    })();

    if (f) {
      const m = f.mimetype || '';
      if (m.startsWith('audio/') || m.startsWith('video/')) {
        texto += '\n' + await transcrever(f);
      } else if (m.startsWith('image/')) {
        isImage = true;
        model = M.vision;
      } else {
        model = M.file;
        const doc = await lerDoc(f), cab = doc.split('\n').slice(0, 2).join('\n');
        const todas = dividir(doc, 3500), ch = todas.slice(0, 8);
        cortado = todas.length > ch.length;
        partes = ch.map((c, i) =>
          `${texto}\n\nConteúdo do arquivo ${f.originalname}` +
          (ch.length > 1 ? ` (parte ${i + 1} de ${ch.length})` : '') +
          ':\n' + (i ? cab + '\n' : '') + c
        );
      }
    }

    const systemFull = SYS + '\nContexto atual: ' + (req.body.contexto || '{}');
    const acoes = [], resp = [], perguntas = [];

    if (isImage) {
      const promptImg = (texto || '').trim() || 'Analise esta imagem com atenção, interligue os dados e liste dúvidas antes de alterar dados.';
      const raw = await geminiVisao(model, systemFull, hist, promptImg, f.mimetype, f.buffer);
      const j = lerJson(raw);
      if (Array.isArray(j.acoes)) acoes.push(...j.acoes.filter(x => x && x.acao));
      if (Array.isArray(j.perguntas)) perguntas.push(...j.perguntas.filter(Boolean).map(String));
      if (j.resposta) resp.push(j.resposta);
    } else {
      partes = partes || [texto];
      for (const [i, p] of partes.entries()) {
        const d = await completar(model, [
          { role: 'system', content: systemFull },
          ...(i === 0 ? hist : []),
          { role: 'user', content: p.trim() || '(vazio)' },
        ]);
        const raw = (d.choices?.[0]?.message?.content || '').trim();
        if (!raw) throw new Error('O modelo não devolveu resposta. Tente uma seleção menor.');
        const j = lerJson(raw);
        if (Array.isArray(j.acoes)) acoes.push(...j.acoes.filter(x => x && x.acao));
        if (Array.isArray(j.perguntas)) perguntas.push(...j.perguntas.filter(Boolean).map(String));
        if (j.resposta) resp.push(j.resposta);
      }
    }

    let resposta = Array.isArray(partes) && partes.length > 1
      ? `Arquivo lido em ${partes.length} partes. ` + (resp.at(-1) || '')
      : resp.join(' ');
    if (cortado) resposta += ' Atenção: o arquivo é grande e só as primeiras partes foram lidas.';
    res.json({ resposta, perguntas: [...new Set(perguntas)], acoes });
  } catch (e) { fail(res, e); }
});

/* ---------- Brendi ---------- */
let tok = { v: '', exp: 0 };
async function brendiToken() {
  if (E.BRENDI_TOKEN) return E.BRENDI_TOKEN;
  if (tok.v && Date.now() < tok.exp) return tok.v;
  if (!E.BRENDI_API_URL || !E.BRENDI_CLIENT_ID || !E.BRENDI_CLIENT_SECRET) {
    throw new Error('Credenciais da Brendi ausentes no .env');
  }
  const r = await fetch(E.BRENDI_API_URL + (E.BRENDI_TOKEN_PATH || '/oauth/token'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: E.BRENDI_CLIENT_ID,
      client_secret: E.BRENDI_CLIENT_SECRET,
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('Autenticação na Brendi falhou (' + r.status + ')');
  tok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 - 60000 };
  return tok.v;
}

async function bget(p) {
  const r = await fetch(E.BRENDI_API_URL + p, { headers: { Authorization: 'Bearer ' + await brendiToken() } });
  if (!r.ok) throw new Error(`Brendi respondeu ${r.status} em ${p}`);
  return r.json();
}

function forma(s) {
  const n = String(s || '').toLowerCase();
  if (n.includes('pix')) return 'pix';
  if (/din|cash|money/.test(n)) return 'dinheiro';
  if (n.includes('cred')) return 'credito';
  if (n.includes('deb')) return 'debito';
  return 'outros';
}

app.post('/api/externa/sync', async (req, res) => {
  try {
    const ev = await bget(E.BRENDI_EVENTS_PATH || '/events/polling');
    const lista = Array.isArray(ev) ? ev : ev.events || ev.data || [];
    const tipos = (E.BRENDI_EVENT_TYPES || '').split(',').map(s => s.trim()).filter(Boolean);
    const ids = [...new Set(lista
      .filter(e => !tipos.length || tipos.includes(e.type || e.code || e.event || e.eventType || e.status))
      .map(e => e.orderId || e.order_id || e.id).filter(Boolean))];
    const desde = new Date(req.body?.desde || 0).getTime();
    const pedidos = [];
    for (const id of ids) {
      try {
        const o = await bget((E.BRENDI_ORDER_PATH || '/orders/{id}').replace(/\{id\}|\{orderId\}|:orderId|:id/, encodeURIComponent(id)));
        if (new Date(o.createdAt || o.created_at || Date.now()).getTime() < desde) continue;
        pedidos.push({
          id: String(o.id || id),
          cancelado: /cancel/i.test(String(o.status || '')),
          total: +(o.total ?? o.totalPrice ?? o.amount ?? 0),
          forma: forma(o.payment?.method || o.paymentMethod || o.payments?.[0]?.method),
          itens: (o.items || o.products || []).map(i => ({ nome: i.name || i.title, qtd: +(i.quantity || i.qty || 1) })),
        });
      } catch {}
    }
    res.json({ pedidos, eventos: lista.length });
  } catch (e) { fail(res, e); }
});

app.use((q, s) => s.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(E.PORT || 3000, () => console.log('Rodando em http://localhost:' + (E.PORT || 3000)));