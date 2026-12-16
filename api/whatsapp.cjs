const { supabase } = require('../lib/supabase');

module.exports = async function handler(req, res) {
  // Permite apenas POST
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, erro: 'Método não permitido. Use POST.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const mensagem = (body.mensagem || body.text || body.Body || '').trim();

    if (!mensagem) {
      return res.status(400).json({ ok: false, erro: 'Nenhuma mensagem recebida.' });
    }

    const groqApiKey = process.env.GROQ_API_KEY;
    if (!groqApiKey) {
      return res.status(500).json({ ok: false, erro: 'GROQ_API_KEY não configurada no servidor.' });
    }

    // 1. Pede para a Groq extrair a intenção e os dados da mensagem
    const hoje = new Date().toISOString().split('T')[0];
    const promptSistema = `Você é o Nexo, assistente inteligente de estoque e caixa de uma lanchonete.
Data de hoje: ${hoje}.
Analise a mensagem do usuário e responda APENAS com um JSON válido (sem markdown, sem explicações fora do JSON), no formato:
{
  "acao": "entrada_estoque" | "saida_estoque" | "movimentacao_caixa" | "consulta",
  "item": "nome do produto em minúsculo",
  "quantidade": 0,
  "unidade": "un" | "kg" | "g" | "L" | "ml",
  "validade": "YYYY-MM-DD" ou null,
  "valor": 0,
  "tipo_caixa": "entrada" | "saida" | null,
  "resposta_nexo": "frase curta, natural e simpática confirmando o que foi feito ou respondendo ao usuário"
}`;

    const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${groqApiKey}`
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: promptSistema },
          { role: 'user', content: mensagem }
        ]
      })
    });

    if (!groqResponse.ok) {
      const erroGroq = await groqResponse.text();
      return res.status(502).json({ ok: false, erro: 'Erro na Groq API', detalhes: erroGroq });
    }

    const groqData = await groqResponse.json();
    const conteudo = groqData.choices?.[0]?.message?.content || '{}';
    const dados = JSON.parse(conteudo);

    // 2. Executa a ação no Supabase conforme a interpretação
    if (dados.acao === 'entrada_estoque' || dados.acao === 'saida_estoque') {
      const nomeItem = (dados.item || '').trim().toLowerCase();
      const qtd = Number(dados.quantidade) || 0;

      if (nomeItem && qtd > 0) {
        const { data: existente, error: erroBusca } = await supabase
          .from('estoque')
          .select('*')
          .ilike('nome', nomeItem)
          .maybeSingle();

        if (erroBusca) throw erroBusca;

        if (existente) {
          const novaQtd = dados.acao === 'entrada_estoque'
            ? Number(existente.quantidade || 0) + qtd
            : Math.max(0, Number(existente.quantidade || 0) - qtd);

          const atualizacao = { quantidade: novaQtd };
          if (dados.validade) atualizacao.validade = dados.validade;

          const { error: erroUpdate } = await supabase
            .from('estoque')
            .update(atualizacao)
            .eq('id', existente.id);

          if (erroUpdate) throw erroUpdate;
        } else if (dados.acao === 'entrada_estoque') {
          const { error: erroInsert } = await supabase
            .from('estoque')
            .insert({
              nome: nomeItem,
              quantidade: qtd,
              unidade: dados.unidade || 'un',
              validade: dados.validade || null
            });

          if (erroInsert) throw erroInsert;
        }

        // Registra no histórico de movimentações
        await supabase.from('movimentacoes').insert({
          tipo: dados.acao,
          descricao: `${dados.acao === 'entrada_estoque' ? 'Entrada' : 'Saída'}: ${qtd} ${dados.unidade || 'un'} de ${nomeItem}`,
          valor: Number(dados.valor) || 0
        });
      }
    } else if (dados.acao === 'movimentacao_caixa') {
      await supabase.from('movimentacoes').insert({
        tipo: dados.tipo_caixa === 'saida' ? 'saida_caixa' : 'entrada_caixa',
        descricao: dados.item || mensagem,
        valor: Number(dados.valor) || 0
      });
    }

    return res.status(200).json({
      ok: true,
      interpretacao: dados,
      resposta: dados.resposta_nexo || 'Comando processado pelo Nexo!'
    });

  } catch (err) {
    console.error('[Nexo /api/whatsapp] Erro:', err);
    return res.status(500).json({
      ok: false,
      erro: err.message || 'Erro interno ao processar mensagem.'
    });
  }
};
