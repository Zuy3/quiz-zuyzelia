// Cloudflare Worker "zuyzelia-api" — quiz Barriga Chapada
// Rotas:
//   POST /lead     -> chamada pelo quiz (nome, e-mail, consentimento, utm_source)
//   POST /hotmart  -> chamada pelo webhook da Hotmart v2 (compra, Pix pendente, reembolso)
//   GET  /health   -> verificação rápida
//   outras rotas   -> ficheiros estáticos do repositório (index.html)
//
// Configuração:
//   wrangler.jsonc "vars": ALLOWED_ORIGIN, EO_LIST_ID
//   Segredos no painel da Cloudflare (nunca no GitHub): EO_API_KEY, HOTTOK

import { createHash } from "node:crypto";

const EO = "https://api.emailoctopus.com";

const HOTMART_TAGS = {
  PURCHASE_APPROVED: { cliente: true, "pix-pendente": false },
  PURCHASE_COMPLETE: { cliente: true, "pix-pendente": false },
  PURCHASE_BILLET_PRINTED: { "pix-pendente": true },
  PURCHASE_DELAYED: { "pix-pendente": true },
  PURCHASE_EXPIRED: { "pix-pendente": false },
  PURCHASE_REFUNDED: { reembolso: true, cliente: false },
  PURCHASE_CHARGEBACK: { reembolso: true, cliente: false },
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);

    if (url.pathname === "/health") {
      return json({ ok: true, eo_key: Boolean(env.EO_API_KEY), hottok: Boolean(env.HOTTOK), list: Boolean(env.EO_LIST_ID) }, 200, cors);
    }

    if (url.pathname === "/lead" || url.pathname === "/hotmart") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (req.method !== "POST") return json({ error: "method" }, 405, cors);
      try {
        return url.pathname === "/lead" ? await lead(req, env, cors) : await hotmart(req, env);
      } catch (e) {
        return json({ error: "server", detail: String(e) }, 500, cors);
      }
    }

    // Qualquer outra rota: ficheiros estáticos
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return json({ error: "not_found" }, 404, cors);
  },
};

// ---------- /lead ----------
async function lead(req, env, cors) {
  const b = await req.json().catch(() => ({}));
  const email = String(b.email || "").trim().toLowerCase();
  // Só o primeiro nome, com inicial maiúscula ("josé bicho" -> "José")
  const primeiro = String(b.nome || "").trim().split(/\s+/)[0] || "";
  const nome = primeiro ? (primeiro.charAt(0).toLocaleUpperCase("pt-BR") + primeiro.slice(1).toLocaleLowerCase("pt-BR")).slice(0, 40) : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "email" }, 400, cors);

  // Aceita true, "true", "on", "sim", "yes", 1 (o quiz pode enviar como texto)
  const c = b.consentimento ?? b.consent ?? b.optin;
  const consent = c === true || c === 1 || ["true", "on", "sim", "yes", "1"].includes(String(c).trim().toLowerCase());

  // LGPD: sem consentimento não se grava nada no EmailOctopus.
  // Responde 200 para o quiz avançar para a oferta.
  if (!consent) return json({ ok: true, skip: "sem_consentimento" }, 200, cors);

  const hoje = new Date().toISOString().slice(0, 10);

  // Só nome, e-mail, consentimento, origem e data. Nenhuma resposta de saúde.
  const body = {
    email_address: email,
    fields: {
      FirstName: nome || null,
      Consentimento: "sim",
      Origem: String(b.utm_source || "direto").slice(0, 40),
      DataQuiz: hoje,
    },
    tags: { "quiz-barriga": true, optin: true },
    status: "subscribed",
  };

  const r = await eo(env, "PUT", `/lists/${env.EO_LIST_ID}/contacts`, body);
  if (!r.ok) return json({ error: "emailoctopus", status: r.status, detail: await r.text() }, 502, cors);
  return json({ ok: true }, 200, cors);
}

// ---------- /hotmart ----------
async function hotmart(req, env) {
  if (!env.HOTTOK || req.headers.get("X-HOTMART-HOTTOK") !== env.HOTTOK) {
    return json({ error: "hottok" }, 401);
  }

  const p = await req.json().catch(() => ({}));
  const evento = p.event;
  const email = String(p?.data?.buyer?.email || "").trim().toLowerCase();
  if (!email) return json({ ok: true, skip: "sem_email" });

  const tags = HOTMART_TAGS[evento];
  if (!tags) return json({ ok: true, skip: evento || "sem_evento" });

  // Atualiza só quem já é lead do quiz (404 = comprou sem passar pelo quiz)
  const id = await md5(email);
  const r = await eo(env, "PUT", `/lists/${env.EO_LIST_ID}/contacts/${id}`, { tags });
  if (r.status === 404) return json({ ok: true, skip: "nao_e_lead" });
  if (!r.ok) return json({ error: "emailoctopus", status: r.status }, 502);
  return json({ ok: true, evento });
}

// ---------- utilidades ----------
function corsHeaders(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const allow = allowed.includes(origin) ? origin : allowed[0] || "*";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function eo(env, method, path, body) {
  return fetch(EO + path, {
    method,
    headers: { Authorization: `Bearer ${env.EO_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function md5(s) {
  // ID do contacto no EmailOctopus = MD5 do e-mail em minúsculas
  return createHash("md5").update(s).digest("hex");
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
