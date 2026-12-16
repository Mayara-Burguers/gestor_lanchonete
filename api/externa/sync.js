let tok = { v: '', exp: 0 };

async function brendiToken() {
  const E = process.env;
  if (E.BRENDI_TOKEN) return E.BRENDI_TOKEN;
  if (tok.v && Date.now() < tok.exp) return tok.v;
  if (!E.BRENDI_API_URL || !E.BRENDI_CLIENT_ID || !E.BRENDI_CLIENT_SECRET) {
    throw new Error('Credenciais da Brendi ausentes nas variáveis de ambiente da Vercel.');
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
  if (!r.ok || !d.access_token) {
    throw new Error('Autenticação na Brendi falhou (HTTP ' + r.status + ')');
  }
  tok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 - 60000 };
  return tok.v;
}

async function bget(p) {
  const E = process.env;
  const r = await fetch(E.BRENDI_API_URL + p, {
    headers: { Authorization: 'Bearer ' + (await brendiToken()) },
  });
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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' });

  try {
    const E = process.env;
    const ev = await bget(E.BRENDI_EVENTS_PATH || '/events/polling');
    const lista = Array.isArray(ev) ? ev : ev.events || ev.data || [];
    const tipos = (E.BRENDI_EVENT_TYPES || '').split(',').map(s => s.trim()).filter(Boolean);
    const ids = [
      ...new Set(
        lista
          .filter(e => !tipos.length || tipos.includes(e.type || e.code || e.event || e.eventType || e.status))
          .map(e => e.orderId || e.order_id || e.id)
          .filter(Boolean)
      ),
    ];

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const desde = new Date(body.desde || 0).getTime();
    const pedidos = [];

    for (const id of ids) {
      try {
        const pathOrder = (E.BRENDI_ORDER_PATH || '/orders/{id}').replace(
          /\{id\}|\{orderId\}|:orderId|:id/,
          encodeURIComponent(id)
        );
        const o = await bget(pathOrder);
        if (new Date(o.createdAt || o.created_at || Date.now()).getTime() < desde) continue;
        pedidos.push({
          id: String(o.id || id),
          cancelado: /cancel/i.test(String(o.status || '')),
          total: +(o.total ?? o.totalPrice ?? o.amount ?? 0),
          forma: forma(o.payment?.method || o.paymentMethod || o.payments?.[0]?.method),
          itens: (o.items || o.products || []).map(i => ({
            nome: i.name || i.title,
            qtd: +(i.quantity || i.qty || 1),
          })),
        });
      } catch {}
    }

    return res.status(200).json({ pedidos, eventos: lista.length });
  } catch (e) {
    return res.status(500).json({ erro: e.message || String(e) });
  }
}
