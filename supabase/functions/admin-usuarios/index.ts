// Edge Function "admin-usuarios" — gestão de usuários só pelo administrador.
//
// Ações (POST, com o JWT do administrador logado no cabeçalho Authorization):
//   { acao: "criar", matricula, nome, papel, senha_temporaria }
//   { acao: "desativar" | "reativar", usuario_id }
//   { acao: "redefinir_senha", usuario_id, senha_temporaria }
//
// A matrícula vira um e-mail técnico determinístico: <matricula>@cgtd.local
// (minúsculas, só letras/números/ponto/hífen). O usuário digita só a
// matrícula na tela de login; o site faz a mesma conversão.
//
// A SUPABASE_SERVICE_ROLE_KEY existe só no ambiente da função. Nunca
// coloque essa chave no site ou no GitHub.
// Deploy: veja o README.md. "Verify JWT" pode ficar LIGADO nesta função.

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

export function emailTecnico(matricula: string): string {
  const limpa = matricula
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9.-]/g, "");
  return `${limpa}@cgtd.local`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "método não permitido" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

  // 1) Quem está chamando precisa estar logado e ser administrador ativo.
  const authHeader = req.headers.get("Authorization") ?? "";
  const clienteUsuario = createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: quem, error: erroQuem } = await clienteUsuario.auth.getUser();
  if (erroQuem || !quem.user) return json({ erro: "não autenticado" }, 401);

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });

  const { data: perfilChamador } = await admin
    .from("perfis")
    .select("id, nome, matricula, papel, ativo")
    .eq("id", quem.user.id)
    .maybeSingle();

  if (!perfilChamador || !perfilChamador.ativo || perfilChamador.papel !== "administrador") {
    return json({ erro: "somente o administrador pode gerenciar usuários" }, 403);
  }

  let corpo: Record<string, unknown>;
  try {
    corpo = await req.json();
  } catch {
    return json({ erro: "corpo inválido" }, 400);
  }

  const auditar = async (acao: string, entidadeId: string, detalhes: unknown) => {
    await admin.from("auditoria").insert({
      ator_id: quem.user.id,
      ator_rotulo: `${perfilChamador.nome} (${perfilChamador.matricula} · administrador)`,
      acao,
      entidade: "perfis",
      entidade_id: entidadeId,
      detalhes,
    });
  };

  const acao = String(corpo.acao ?? "");

  if (acao === "criar") {
    const matricula = String(corpo.matricula ?? "").trim();
    const nome = String(corpo.nome ?? "").trim();
    const papel = String(corpo.papel ?? "");
    const senha = String(corpo.senha_temporaria ?? "");

    if (!matricula || !nome) return json({ erro: "matrícula e nome são obrigatórios" }, 400);
    if (!["administrador", "editor"].includes(papel)) return json({ erro: "papel inválido" }, 400);
    if (senha.length < 8) return json({ erro: "senha temporária deve ter pelo menos 8 caracteres" }, 400);

    const { data: existente } = await admin
      .from("perfis")
      .select("id")
      .eq("matricula", matricula)
      .maybeSingle();
    if (existente) return json({ erro: "já existe usuário com esta matrícula" }, 409);

    const { data: criado, error: erroCriar } = await admin.auth.admin.createUser({
      email: emailTecnico(matricula),
      password: senha,
      email_confirm: true,
      user_metadata: { matricula, nome, papel },
    });
    if (erroCriar || !criado.user) {
      return json({ erro: `falha ao criar usuário: ${erroCriar?.message ?? "erro desconhecido"}` }, 400);
    }

    const { error: erroPerfil } = await admin.from("perfis").insert({
      id: criado.user.id,
      matricula,
      nome,
      papel,
      ativo: true,
      trocar_senha: true,
    });
    if (erroPerfil) {
      // Desfaz a criação para não deixar usuário sem perfil.
      await admin.auth.admin.deleteUser(criado.user.id);
      return json({ erro: `falha ao criar perfil: ${erroPerfil.message}` }, 400);
    }

    await auditar("usuario_criado", criado.user.id, { matricula, nome, papel });
    return json({ ok: true, usuario_id: criado.user.id });
  }

  if (acao === "desativar" || acao === "reativar") {
    const usuarioId = String(corpo.usuario_id ?? "");
    if (!usuarioId) return json({ erro: "usuario_id obrigatório" }, 400);
    if (usuarioId === quem.user.id) {
      return json({ erro: "o administrador não pode desativar a si mesmo" }, 400);
    }
    const ativar = acao === "reativar";
    const { error } = await admin
      .from("perfis")
      .update({ ativo: ativar, atualizado_em: new Date().toISOString() })
      .eq("id", usuarioId);
    if (error) return json({ erro: error.message }, 400);
    // Bloqueia também o login no Auth enquanto estiver desativado.
    await admin.auth.admin.updateUserById(usuarioId, {
      ban_duration: ativar ? "none" : "876000h",
    });
    await auditar(ativar ? "usuario_reativado" : "usuario_desativado", usuarioId, {});
    return json({ ok: true });
  }

  if (acao === "redefinir_senha") {
    const usuarioId = String(corpo.usuario_id ?? "");
    const senha = String(corpo.senha_temporaria ?? "");
    if (!usuarioId) return json({ erro: "usuario_id obrigatório" }, 400);
    if (senha.length < 8) return json({ erro: "senha temporária deve ter pelo menos 8 caracteres" }, 400);
    const { error } = await admin.auth.admin.updateUserById(usuarioId, { password: senha });
    if (error) return json({ erro: error.message }, 400);
    await admin
      .from("perfis")
      .update({ trocar_senha: true, atualizado_em: new Date().toISOString() })
      .eq("id", usuarioId);
    await auditar("senha_redefinida_pelo_admin", usuarioId, {});
    return json({ ok: true });
  }

  return json({ erro: "ação inválida" }, 400);
});
