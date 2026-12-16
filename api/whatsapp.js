const { supabase } = require('../lib/supabase');

import { supabase } from '../lib/supabase.js';

async function interpretarComandoComGroq(texto) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return { acao: 'desconhecido', resposta: 'Configurei o webhook, mas falta a GROQ_API_KEY para entender comandos livres.' };
  }

  const prompt = `
Você é o Nexo, assistente operacional de estoque, validade e caixa.
Analise a mensagem do usuário e responda APENAS em JSON válido neste formato:
{
  "acao": "entrada_estoque" | "saida_estoque" | "venda" | "consultar_validade" | "resumo_caixa" | "outro",
  "item": string | null,
  "quantidade": number | null,
  "unidade": string | null,
  "validade": "YYYY-MM-DD" | null,
  "valor": number | null,
  "forma_pagamento": string | null,
  "descricao": string,
  "resposta_curta": string
}

Mensagem: "${texto}"
`;

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }]
    })
  });

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || '{}';
  return JSON.parse(raw);
}

async function executarNoBanco(comando, textoOriginal) {
  if (comando.acao === 'entrada_estoque' && comando.item) {
    const qtd = Number(comando.quantidade || 1);
    const { data: existentes } = await supabase
      .from('estoque')
      .select('*')
      .ilike('nome', comando.item)
      .limit(1);

    if (existentes && existentes.length > 0) {
      const atual = existentes[0];
      const novaQtd = Number(atual.quantidade) + qtd;
      await supabase
        .from('estoque')
        .update({
          quantidade: novaQtd,
          validade: comando.validade || atual.validade,
          atualizado_em: new Date().toISOString()
        })
        .eq('id', atual.id);
    } else {
      await supabase.from('estoque').insert({
        nome: comando.item,
        quantidade: qtd,
        unidade: comando.unidade || 'un',
        validade: comando.validade || null
      });
    }

    await supabase.from('movimentacoes').insert({
      tipo: 'entrada_estoque',
      descricao: `Entrada: ${qtd} ${comando.unidade || 'un'} de ${comando.item}`,
      valor: Number(comando.valor || 0),
      origem: 'whatsapp'
    });

    return comando.resposta_curta || `Pronto! Registrei +${qtd} de ${comando.item} no estoque.`;
  }

  if (comando.acao === 'saida_estoque' && comando.item) {
    const qtd = Number(comando.quantidade || 1);
    const { data: existentes } = await supabase
      .from('estoque')
      .select('*')
      .ilike('nome', comando.item)
      .limit(1);

    if (existentes && existentes.length > 0) {
      const atual = existentes[0];
      const novaQtd = Math.max(0, Number(atual.quantidade) - qtd);
      await supabase
        .from('estoque')
        .update({ quantidade: novaQtd, atualizado_em: new Date().toISOString() })
        .eq('id', atual.id);
    }

    await supabase.from('movimentacoes').insert({
      tipo: 'saida_estoque',
      descricao: `Saída: ${qtd} ${comando.unidade || 'un'} de ${comando.item}`,
      origem: 'whatsapp'
    });

    return comando.resposta_curta || `Beleza! Dei saída de ${qtd} de ${comando.item}.`;
  }

  if (comando.acao === 'venda') {
    const valor = Number(comando.valor || 0);
    await supabase.from('movimentacoes').insert({
      tipo: 'venda',
      descricao: comando.descricao || textoOriginal,
      valor,
      forma_pagamento: comando.forma_pagamento || null,
      origem: 'whatsapp'
    });
    return comando.resposta_curta || `Venda de R$ ${valor.toFixed(2)} registrada no caixa!`;
  }

  if (comando.acao === 'consultar_validade') {
    const { data: itens } = await supabase
      .from('estoque')
      .select('nome, quantidade, unidade, validade')
      .not('validade', 'is', null)
      .order('validade', { ascending: true })
      .limit(5);

    if (!itens || itens.length === 0) {
      return 'Não há itens com data de validade cadastrada no momento.';
    }

    const lista = itens
      .map(i => `• ${i.nome} (${i.quantidade} ${i.unidade}) — vence em ${i.validade}`)
      .join('\n');
    return `Próximas validades no Nexo:\n${lista}`;
  }

  if (comando.acao === 'resumo_caixa') {
    const { data: vendas } = await supabase
      .from('movimentacoes')
      .select('valor')
      .eq('tipo', 'venda');

    const total = (vendas || []).reduce((acc, m) => acc + Number(m.valor || 0), 0);
    return `Total de vendas registradas no Nexo: R$ ${total.toFixed(2)}.`;
  }

  return comando.resposta_curta || 'Nexo recebeu sua mensagem! Pode me dizer o que entrou, saiu, vendeu ou perguntar sobre validades.';
}

async function enviarMensagemWhatsApp(para, texto) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId || !para) return;

  await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: 'text',
      text: { body: texto }
    })
  });
}

export default async function handler(req, res) {
  // Verificação inicial do webhook da Meta
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Token inválido');
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  try {
    const body = req.body || {};

    // Formato oficial Meta WhatsApp Cloud API
    const entry = body?.entry?.[0];
    const change = entry?.changes?.[0];
    const message = change?.value?.messages?.[0];

    let remetente = null;
    let textoMensagem = null;

    if (message) {
      remetente = message.from;
      textoMensagem = message.text?.body || '';
    } else if (body.mensagem || body.texto) {
      // Fallback para testes diretos via POST { "mensagem": "..." }
      remetente = body.telefone || null;
      textoMensagem = body.mensagem || body.texto;
    }

    if (!textoMensagem) {
      return res.status(200).json({ ok: true, ignorado: true });
    }

    const comando = await interpretarComandoComGroq(textoMensagem);
    const respostaTexto = await executarNoBanco(comando, textoMensagem);

    if (remetente) {
      await enviarMensagemWhatsApp(remetente, respostaTexto);
    }

    return res.status(200).json({
      ok: true,
      comando,
      resposta: respostaTexto
    });
  } catch (err) {
    console.error('[Nexo WhatsApp Error]', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}
