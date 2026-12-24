// Edge Function "visualizador" — acesso somente leitura por link com token.
//
// O site chama esta função com POST { token, ano?, mes? }. O token nunca vai
// na URL da requisição (no link ele fica depois do #, que o navegador não
// envia ao servidor). Aqui comparamos o hash SHA-256 do token com o banco,
// conferimos validade/revogação, registramos o acesso na auditoria e
// devolvemos os dados do painel em modo leitura.
//
// A SUPABASE_SERVICE_ROLE_KEY existe só no ambiente da função (o Supabase
// injeta automaticamente). Nunca coloque essa chave no site ou no GitHub.
//
// Deploy: veja o README.md (painel do Supabase ou CLI). Importante: esta
// função deve ficar com "Verify JWT" DESLIGADO, porque o visualizador não
// tem login — quem autentica é o token validado aqui dentro.

import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

async function sha256Hex(texto: string): Promise<string> {
  const dados = new TextEncoder().encode(texto);
  const hash = await crypto.subtle.digest("SHA-256", dados);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "método não permitido" }, 405);

  let corpo: { token?: string; ano?: number; mes?: number; registrar_acesso?: boolean };
  try {
    corpo = await req.json();
  } catch {
    return json({ erro: "corpo inválido" }, 400);
  }

  const token = String(corpo.token ?? "").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return json({ erro: "link inválido" }, 401);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const tokenHash = await sha256Hex(token);
  const { data: link, error: erroLink } = await supabase
    .from("links_visualizador")
    .select("id, rotulo, expira_em, revogado_em, acessos")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (erroLink || !link) return json({ erro: "link inválido" }, 401);
  if (link.revogado_em) return json({ erro: "link revogado" }, 401);
  if (new Date(link.expira_em).getTime() < Date.now()) {
    return json({ erro: "link expirado" }, 401);
  }

  // Período: o pedido, ou o mês mais recente que tiver status lançado.
  let ano = Number(corpo.ano) || 0;
  let mes = Number(corpo.mes) || 0;
  if (!ano || !mes) {
    const { data: ultimo } = await supabase
      .from("status_mensal")
      .select("ano, mes")
      .order("ano", { ascending: false })
      .order("mes", { ascending: false })
      .limit(1)
      .maybeSingle();
    ano = ultimo?.ano ?? new Date().getFullYear();
    mes = ultimo?.mes ?? new Date().getMonth() + 1;
  }

  const [comandos, bases, status] = await Promise.all([
    supabase.from("comandos").select("id, nome, ordem").order("ordem"),
    supabase
      .from("bases")
      .select("id, comando_id, nome, unidade, comandante, ativa, ordem")
      .order("ordem"),
    supabase
      .from("status_mensal")
      .select("base_id, ano, mes, visitas, projetos, acoes")
      .eq("ano", ano)
      .eq("mes", mes),
  ]);

  if (comandos.error || bases.error || status.error) {
    return json({ erro: "falha ao carregar dados" }, 500);
  }

  // Registra o acesso (contador + auditoria), exceto ao só trocar o mês
  // na mesma visita. Falha aqui não bloqueia a leitura.
  if (corpo.registrar_acesso !== false) {
  await supabase
    .from("links_visualizador")
    .update({
      acessos: (link.acessos ?? 0) + 1,
      ultimo_acesso_em: new Date().toISOString(),
    })
    .eq("id", link.id);

  await supabase.from("auditoria").insert({
    ator_id: null,
    ator_rotulo: `Visualizador (link: ${link.rotulo})`,
    acao: "acesso_visualizador",
    entidade: "links_visualizador",
    entidade_id: link.id,
    detalhes: { ano, mes },
  });
  }

  return json({
    rotulo: link.rotulo,
    expira_em: link.expira_em,
    ano,
    mes,
    comandos: comandos.data,
    bases: bases.data,
    status: status.data,
  });
});
