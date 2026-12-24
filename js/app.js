// Monitoramento das BCS — CGTD/DPCDH/PMBA
// Site estático (GitHub Pages) + Supabase (Auth, banco, RLS, Edge Functions).
// Papéis: administrador (tudo), editor (dados + link), visualizador (link, leitura).
"use strict";

const byId = (id) => document.getElementById(id);
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const normalize = (value) =>
  String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR");
const percent = new Intl.NumberFormat("pt-BR", { style: "percent" });
const dataHora = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const dataCurta = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" });
const dataLonga = new Intl.DateTimeFormat("pt-BR", { dateStyle: "full" });
const mesCurto = new Intl.DateTimeFormat("pt-BR", { month: "short" });

const MESES = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const NOMES_PLANILHAS = ["Visitas e Reuniões Comunitárias", "Projetos Policiais Sociais", "Ações Policiais Sociais"];
const COLUNAS = ["visitas", "projetos", "acoes"];
const LETRAS = ["V", "P", "A"];
const ASSINATURA = "1º Ten PM Seara\nCoordenação de Polícia Comunitária – CGTD/DPCDH/PMBA";
const CATEGORIAS = [
  { key: "O", tone: "green", label: "Completas", detail: "As três planilhas preenchidas", icon: "check" },
  { key: "P", tone: "red", label: "Com pendência", detail: "Uma ou mais planilhas pendentes", icon: "alert" },
  { key: "N", tone: "amber", label: "Não verificadas", detail: "Aguardando conferência", icon: "clock" },
];
const STATUS_LABEL = { O: "Preenchido", P: "Pendente", N: "Não verificado" };
const PROXIMO_STATUS = { O: "P", P: "N", N: "O" };
const PAGINAS = {
  "visao-geral": "Visão geral", bases: "Bases por CPR", graficos: "Gráficos",
  alertas: "Alertas", links: "Link do visualizador",
  administracao: "Administração", auditoria: "Auditoria",
};
// Cadência mensal: dia 27, último dia, dia 2, dia 4 (prazo final dia 5).
const ALERTAS = [
  { key: "lembrete27", nome: "Lembrete — dia 27", dia: 27, deslocaMes: 0,
    resumo: "Dia 27 · Lembrete para concluir o preenchimento" },
  { key: "orientacao", nome: "Orientação — último dia do mês", dia: 31, deslocaMes: 0, ultimoDia: true,
    resumo: "Último dia do mês · Abertura/orientação e prazo" },
  { key: "lembrete2", nome: "Lembrete a pendentes — dia 2", dia: 2, deslocaMes: 1,
    resumo: "Dia 2 do mês seguinte · Só para quem não preencheu" },
  { key: "ultima4", nome: "Última chamada — dia 4", dia: 4, deslocaMes: 1,
    resumo: "Dia 4 pela manhã · Última chamada (prazo final dia 5)" },
];

const estado = {
  supabase: null,
  perfil: null,          // { id, matricula, nome, papel, ativo, trocar_senha }
  visualizador: false,   // true quando entrou pelo link (somente leitura)
  rotuloVisualizador: "",
  comandos: [],
  bases: [],
  status: new Map(),     // base_id -> { visitas, projetos, acoes }
  ano: 2026,
  mes: 11,
  mesExiste: false,
  pagina: "visao-geral",
  auditoria: [],
};

let noticeTimer;
function announce(texto) {
  clearTimeout(noticeTimer);
  byId("notice").textContent = texto;
  noticeTimer = setTimeout(() => { byId("notice").textContent = ""; }, 5000);
}

function configurado() {
  const c = window.CGTD_CONFIG || {};
  return Boolean(
    c.SUPABASE_URL && c.SUPABASE_ANON_KEY &&
    !c.SUPABASE_URL.includes("COLE_AQUI") &&
    !c.SUPABASE_ANON_KEY.includes("COLE_AQUI") &&
    /^https:\/\/.+\.supabase\.co\/?$/.test(c.SUPABASE_URL.trim())
  );
}

// Matrícula -> e-mail técnico (mesma regra da Edge Function admin-usuarios).
function emailTecnico(matricula) {
  const limpa = String(matricula).trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9.-]/g, "");
  return `${limpa}@cgtd.local`;
}

function mostrarTela(id) {
  for (const tela of ["tela-config", "tela-login", "tela-senha", "app"]) {
    byId(tela).hidden = tela !== id;
  }
}

function ehAdmin() { return estado.perfil?.papel === "administrador"; }
function ehEquipe() { return Boolean(estado.perfil) && !estado.visualizador; }
function podeEditar() { return ehEquipe(); }

// ---------------------------------------------------------------------------
// Dados / cálculos
// ---------------------------------------------------------------------------

function statusDaBase(baseId) {
  return estado.status.get(baseId) || { visitas: "N", projetos: "N", acoes: "N" };
}
function categoriaDaBase(base) {
  const s = statusDaBase(base.id);
  const valores = COLUNAS.map((c) => s[c]);
  if (valores.includes("P")) return "P";
  if (valores.every((v) => v === "O")) return "O";
  return "N";
}
function basesAtivas() { return estado.bases.filter((b) => b.ativa); }
function totais(lista) {
  const counts = { O: 0, P: 0, N: 0 };
  for (const base of lista) counts[categoriaDaBase(base)] += 1;
  return counts;
}
function nomeComando(id) {
  return estado.comandos.find((c) => c.id === id)?.nome || "";
}
function referenciaTexto() { return `${MESES[estado.mes - 1]} de ${estado.ano}`; }

async function carregarDadosEquipe() {
  const [comandos, bases, status] = await Promise.all([
    estado.supabase.from("comandos").select("id, nome, ordem").order("ordem"),
    estado.supabase.from("bases")
      .select("id, comando_id, nome, unidade, comandante, ativa, ordem").order("ordem"),
    estado.supabase.from("status_mensal")
      .select("base_id, visitas, projetos, acoes")
      .eq("ano", estado.ano).eq("mes", estado.mes),
  ]);
  if (comandos.error) throw comandos.error;
  if (bases.error) throw bases.error;
  if (status.error) throw status.error;
  estado.comandos = comandos.data;
  estado.bases = bases.data;
  estado.status = new Map(status.data.map((s) => [s.base_id, s]));
  estado.mesExiste = status.data.length > 0;
}

async function carregarStatusDoMes() {
  if (estado.visualizador) {
    await carregarDadosVisualizador(estado.tokenVisualizador, estado.ano, estado.mes);
    return;
  }
  const { data, error } = await estado.supabase
    .from("status_mensal")
    .select("base_id, visitas, projetos, acoes")
    .eq("ano", estado.ano).eq("mes", estado.mes);
  if (error) throw error;
  estado.status = new Map(data.map((s) => [s.base_id, s]));
  estado.mesExiste = data.length > 0;
}

// ---------------------------------------------------------------------------
// Renderização do painel
// ---------------------------------------------------------------------------

function proximaDataAlerta(alerta) {
  const hoje = new Date();
  const base = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  for (let ciclo = -1; ciclo <= 1; ciclo += 1) {
    const ref = new Date(base.getFullYear(), base.getMonth() + ciclo, 1);
    const alvo = new Date(ref.getFullYear(), ref.getMonth() + alerta.deslocaMes, 1);
    const ultimo = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate();
    const dia = alerta.ultimoDia ? ultimo : Math.min(alerta.dia, ultimo);
    const data = new Date(alvo.getFullYear(), alvo.getMonth(), dia);
    if (data >= base) {
      return { data, dias: Math.round((data - base) / 86400000) };
    }
  }
  return { data: base, dias: 0 };
}

function renderVisaoGeral() {
  const ativas = basesAtivas();
  const counts = totais(ativas);
  byId("referencia-texto").textContent = referenciaTexto();

  const cards = [
    { value: ativas.length, tone: "teal", label: "Bases ativas",
      detail: `19 cadastradas · ${estado.comandos.length} comandos regionais`, icon: "building" },
    ...CATEGORIAS.map((c) => ({ ...c, value: counts[c.key] })),
  ];
  byId("kpis").innerHTML = cards.map((card) => `
    <article class="card kpi">
      <div class="kpi-heading"><span class="tile ${card.tone}">${icon(card.icon)}</span>
      <h3>${escapeHtml(card.label)}</h3></div>
      <strong class="kpi-value">${card.value}</strong>
      <p>${escapeHtml(card.detail)}</p>
    </article>`).join("");

  const total = ativas.length || 1;
  let angulo = 0;
  const paradas = CATEGORIAS.filter((c) => counts[c.key] > 0).map((c) => {
    const inicio = angulo;
    angulo += (counts[c.key] / total) * 360;
    return `var(--${c.tone}-chart) ${inicio}deg ${angulo}deg`;
  });
  byId("donut").style.background = paradas.length
    ? `conic-gradient(${paradas.join(", ")})` : "var(--border)";
  byId("donut-total").textContent = ativas.length;
  byId("legenda").innerHTML = CATEGORIAS.map((c) => `
    <li><span class="dot ${c.tone}"></span><span>${c.label}</span>
    <strong>${counts[c.key]}</strong><small>${percent.format(counts[c.key] / total)}</small></li>`).join("");

  const proximos = ALERTAS.map((a) => ({ ...a, ...proximaDataAlerta(a) }))
    .sort((x, y) => x.data - y.data);
  byId("agenda").innerHTML = proximos.map(({ nome, data, dias }) => {
    const restante = dias === 0 ? "Hoje" : dias === 1 ? "Amanhã" : `Em ${dias} dias`;
    return `<li>
      <span class="date-tile" aria-hidden="true"><strong>${String(data.getDate()).padStart(2, "0")}</strong>
      <small>${escapeHtml(mesCurto.format(data).replace(".", ""))}</small></span>
      <span class="agenda-name"><strong>${escapeHtml(nome)}</strong>
      <small>${escapeHtml(dataLonga.format(data))}</small></span>
      <span class="date-badge${dias === 0 ? " today" : ""}">${restante}</span>
    </li>`;
  }).join("");
}

function chipStatus(base, colunaIndice) {
  const coluna = COLUNAS[colunaIndice];
  const valor = statusDaBase(base.id)[coluna];
  const categoria = CATEGORIAS.find((c) => c.key === valor);
  const rotulo = `${base.nome} — ${NOMES_PLANILHAS[colunaIndice]}: ${STATUS_LABEL[valor]}` +
    (podeEditar() ? `. Alterar para ${STATUS_LABEL[PROXIMO_STATUS[valor]]}.` : ".");
  const conteudo = `${LETRAS[colunaIndice]}${icon(categoria.icon)}`;
  if (!podeEditar()) {
    return `<span class="status-chip ${categoria.tone}" title="${escapeHtml(rotulo)}"
      aria-label="${escapeHtml(rotulo)}">${conteudo}</span>`;
  }
  return `<button class="status-chip ${categoria.tone}" type="button"
    data-base="${base.id}" data-coluna="${colunaIndice}"
    title="${escapeHtml(rotulo)}" aria-label="${escapeHtml(rotulo)}">${conteudo}</button>`;
}

function renderBases() {
  const busca = normalize(byId("base-search").value.trim());
  const regiao = byId("base-region").value;
  const visiveis = estado.bases.filter((base) =>
    (regiao === "" || base.comando_id === Number(regiao)) &&
    normalize(`${base.nome} ${base.unidade} ${base.comandante} ${nomeComando(base.comando_id)}`).includes(busca));
  byId("table-count").textContent = `${visiveis.length} ${visiveis.length === 1 ? "base" : "bases"}`;
  byId("table-empty").hidden = visiveis.length > 0;
  byId("table-wrap").hidden = visiveis.length === 0;
  byId("table-key-edicao").hidden = !podeEditar();

  const grupos = estado.comandos.map((comando) => {
    const membros = visiveis.filter((b) => b.comando_id === comando.id);
    if (!membros.length) return "";
    const linhas = membros.map((base) => {
      if (!base.ativa) {
        return `<tr class="desativada"><th scope="row">${escapeHtml(base.nome)}</th>
          <td>${escapeHtml(base.unidade)}</td><td>${escapeHtml(base.comandante)}</td>
          <td><span class="selo-desativada">Desativada (não se aplica)</span></td></tr>`;
      }
      return `<tr><th scope="row">${escapeHtml(base.nome)}</th>
        <td>${escapeHtml(base.unidade)}</td>
        <td>${base.comandante ? escapeHtml(base.comandante) : '<span class="muted">A informar</span>'}</td>
        <td><div class="sheet-statuses">${[0, 1, 2].map((i) => chipStatus(base, i)).join("")}</div></td></tr>`;
    }).join("");
    return `<tbody><tr class="region-row"><th colspan="4" scope="rowgroup">${escapeHtml(comando.nome)}</th></tr>${linhas}</tbody>`;
  }).join("");

  byId("tabela-bases").innerHTML =
    `<thead><tr><th scope="col">BCS</th><th scope="col">Unidade</th>
     <th scope="col">Comandante</th><th scope="col">Planilhas</th></tr></thead>${grupos}`;
}

function renderGraficos() {
  byId("chart-key").innerHTML = CATEGORIAS.map((c) =>
    `<li><span class="dot ${c.tone}"></span>${c.label}</li>`).join("");

  byId("grafico-regional").innerHTML = estado.comandos.map((comando) => {
    const membros = basesAtivas().filter((b) => b.comando_id === comando.id);
    if (!membros.length) return "";
    const counts = totais(membros);
    const descricao = CATEGORIAS.map((c) => `${c.label}: ${counts[c.key]}`).join(", ");
    const barra = CATEGORIAS.filter((c) => counts[c.key])
      .map((c) => `<span class="${c.tone}" style="flex:${counts[c.key]}"></span>`).join("");
    const rotulos = CATEGORIAS.map((c) =>
      `<span class="${c.tone}"><i class="dot ${c.tone}"></i>${counts[c.key]}</span>`).join("");
    return `<div class="regional-row"><strong>${escapeHtml(comando.nome)}</strong>
      <div class="bar" role="img" aria-label="${escapeHtml(descricao)}" title="${escapeHtml(descricao)}">${barra}</div>
      <span class="regional-count" aria-hidden="true">${rotulos}</span></div>`;
  }).join("");

  byId("status-groups").innerHTML = CATEGORIAS.map((c) => {
    const nomes = basesAtivas().filter((b) => categoriaDaBase(b) === c.key).map((b) => b.nome);
    return `<article class="card page-card group-card">
      <div class="card-heading"><h2>${c.label}</h2><span class="tile ${c.tone}">${icon(c.icon)}</span></div>
      ${nomes.length
        ? `<ul class="base-list">${nomes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`
        : '<p class="muted">Nenhuma base nesta situação.</p>'}
    </article>`;
  }).join("");
}

function pendenciasPorPlanilha() {
  return NOMES_PLANILHAS.map((nome, i) => ({
    nome,
    bases: basesAtivas().filter((b) => statusDaBase(b.id)[COLUNAS[i]] === "P"),
  }));
}

function textoPendencias() {
  return pendenciasPorPlanilha().map(({ nome, bases }) => {
    const linhas = bases.map((b) => `• BCS ${b.nome}${b.comandante ? ` (${b.comandante})` : ""}`);
    return `*${nome}*\n${linhas.join("\n") || "Sem pendências registradas"}`;
  }).join("\n\n");
}

function mensagemDoAlerta(alerta) {
  const referencia = `${MESES[estado.mes - 1]}/${estado.ano}`;
  const prazo = dataCurta.format(new Date(estado.ano, estado.mes, 5)); // dia 5 do mês seguinte
  const saudacao = "Prezados Comandantes das BCS,\n\n";
  const temPendencia = basesAtivas().some((b) => categoriaDaBase(b) === "P");

  if (alerta.key === "orientacao") {
    const lista = NOMES_PLANILHAS.map((n, i) => `${i + 1}) ${n}`).join("\n");
    return `${saudacao}Orientamos o preenchimento das planilhas de monitoramento da Polícia Comunitária referentes a ${referencia}:\n\n${lista}\n\nPrazo final para o preenchimento: ${prazo}.\n\nPedimos o preenchimento completo de todos os campos. Quando não houver atividade no mês, lançar 0 (zero), pois campo em branco será considerado pendência. Em Visitas e Reuniões, a justificativa é obrigatória. Em caso de dúvidas, procure esta Coordenação.\n\n${ASSINATURA}`;
  }

  if (!temPendencia) {
    const todasCompletas = basesAtivas().every((b) => categoriaDaBase(b) === "O");
    const resumo = todasCompletas
      ? "Todas as bases concluíram o preenchimento das três planilhas. Agradecemos o empenho de todos."
      : "Não há pendências registradas até o momento. Ainda há planilhas aguardando verificação.";
    return `${saudacao}Sobre as planilhas de ${referencia}: ${resumo}\n\n${ASSINATURA}`;
  }

  const aberturas = {
    lembrete27: `Lembramos que o prazo para concluir o preenchimento das planilhas de ${referencia} se encerra em ${prazo}. Até o momento, constam as seguintes pendências:`,
    lembrete2: `Conforme verificação realizada, constam as seguintes pendências no preenchimento das planilhas de ${referencia}. O prazo final é ${prazo}:`,
    ultima4: `Última chamada: constam as seguintes pendências no preenchimento das planilhas de ${referencia}, com prazo final em ${prazo}:`,
  };
  return `${saudacao}${aberturas[alerta.key]}\n\n${textoPendencias()}\n\nSolicitamos aos Comandantes citados que regularizem o preenchimento dentro do prazo. Caso haja algum impedimento, favor informar a esta Coordenação.\n\n${ASSINATURA}`;
}

function renderAlertas() {
  byId("mensagens").innerHTML = ALERTAS.map((alerta, i) => {
    const { data, dias } = proximaDataAlerta(alerta);
    const mensagem = mensagemDoAlerta(alerta);
    return `<article class="card page-card">
      <div class="card-heading">
        <div class="message-heading"><span class="tile teal">${String(i + 1).padStart(2, "0")}</span>
          <div><h2>${escapeHtml(alerta.nome)}</h2><p>${escapeHtml(alerta.resumo)}</p></div>
        </div>
        <span class="date-badge${dias === 0 ? " today" : ""}">${dias === 0 ? "Enviar hoje" : `Próximo: ${dataCurta.format(data)}`}</span>
      </div>
      <label class="field message-field"><span>Texto da mensagem (${escapeHtml(referenciaTexto())})</span>
        <textarea id="mensagem-${alerta.key}" readonly>${escapeHtml(mensagem)}</textarea>
      </label>
      <div class="message-actions">
        <button class="button primary" type="button" data-copiar="${alerta.key}">${icon("copy")} Copiar texto</button>
      </div>
    </article>`;
  }).join("");
}

function renderAvisoMes() {
  const aviso = byId("aviso-mes");
  if (estado.mesExiste) { aviso.hidden = true; return; }
  aviso.hidden = false;
  byId("aviso-mes-texto").innerHTML =
    `<strong>${escapeHtml(referenciaTexto())}</strong> ainda não tem status lançado. ` +
    (podeEditar()
      ? "Crie o mês para começar a conferência (todas as bases ativas entram como “não verificado”)."
      : "Aguardando lançamento pela equipe do CGTD.");
  byId("botao-criar-mes").hidden = !podeEditar();
}

function renderPainel() {
  renderAvisoMes();
  renderVisaoGeral();
  renderBases();
  renderGraficos();
  renderAlertas();
}

// ---------------------------------------------------------------------------
// Navegação
// ---------------------------------------------------------------------------

function paginasPermitidas() {
  const base = ["visao-geral", "bases", "graficos", "alertas"];
  if (ehEquipe()) base.push("links");
  if (ehAdmin()) base.push("administracao", "auditoria");
  return base;
}

function mostrarPagina(pagina, focar = true) {
  if (!paginasPermitidas().includes(pagina)) pagina = "visao-geral";
  const mudou = estado.pagina !== pagina;
  estado.pagina = pagina;
  for (const nome of Object.keys(PAGINAS)) byId(nome).hidden = nome !== pagina;
  byId("breadcrumb-current").textContent = PAGINAS[pagina];
  for (const link of byId("nav").querySelectorAll("[data-page]")) {
    if (link.dataset.page === pagina) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (pagina === "links") carregarLinks().catch((e) => announce(`Erro ao listar links: ${e.message}`));
  if (pagina === "administracao") carregarUsuarios().catch((e) => announce(`Erro ao listar usuários: ${e.message}`));
  if (pagina === "auditoria") carregarAuditoria().catch((e) => announce(`Erro na auditoria: ${e.message}`));
  if (mudou && focar) {
    byId(pagina).querySelector("h1")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function sincronizarHash() {
  const hash = location.hash.slice(1);
  if (hash.startsWith("/ver/")) return; // link do visualizador, tratado na abertura
  mostrarPagina(hash || "visao-geral", false);
}

// ---------------------------------------------------------------------------
// Período (mês/ano)
// ---------------------------------------------------------------------------

function montarSeletoresPeriodo() {
  const selMes = byId("periodo-mes");
  selMes.innerHTML = MESES.map((nome, i) =>
    `<option value="${i + 1}">${nome}</option>`).join("");
  selMes.value = String(estado.mes);
  const selAno = byId("periodo-ano");
  const anoAtual = new Date().getFullYear();
  const anos = [];
  for (let a = 2026; a <= anoAtual + 1; a += 1) anos.push(a);
  selAno.innerHTML = anos.map((a) => `<option value="${a}">${a}</option>`).join("");
  selAno.value = String(estado.ano);
}

async function trocarPeriodo() {
  estado.mes = Number(byId("periodo-mes").value);
  estado.ano = Number(byId("periodo-ano").value);
  try {
    await carregarStatusDoMes();
    renderPainel();
  } catch (e) {
    announce(`Erro ao carregar ${referenciaTexto()}: ${e.message}`);
  }
}

async function criarMes() {
  const linhas = basesAtivas().map((b) => ({
    base_id: b.id, ano: estado.ano, mes: estado.mes,
    visitas: "N", projetos: "N", acoes: "N",
  }));
  const { error } = await estado.supabase.from("status_mensal").insert(linhas);
  if (error) { announce(`Erro ao criar o mês: ${error.message}`); return; }
  await carregarStatusDoMes();
  renderPainel();
  announce(`${referenciaTexto()} criado com ${linhas.length} bases como “não verificado”.`);
}

// ---------------------------------------------------------------------------
// Edição de status
// ---------------------------------------------------------------------------

async function alternarStatus(baseId, colunaIndice, botao) {
  const coluna = COLUNAS[colunaIndice];
  const atual = statusDaBase(baseId)[coluna];
  const novo = PROXIMO_STATUS[atual];
  botao.disabled = true;
  const { error } = await estado.supabase
    .from("status_mensal")
    .update({ [coluna]: novo })
    .eq("base_id", baseId).eq("ano", estado.ano).eq("mes", estado.mes);
  botao.disabled = false;
  if (error) { announce(`Erro ao salvar: ${error.message}`); return; }
  const registro = { ...statusDaBase(baseId), [coluna]: novo };
  estado.status.set(baseId, registro);
  renderPainel();
  const base = estado.bases.find((b) => b.id === baseId);
  announce(`${base?.nome} — ${NOMES_PLANILHAS[colunaIndice]}: ${STATUS_LABEL[novo]}.`);
  document.querySelector(`[data-base="${baseId}"][data-coluna="${colunaIndice}"]`)?.focus();
}

// ---------------------------------------------------------------------------
// Links do visualizador
// ---------------------------------------------------------------------------

async function carregarLinks() {
  const { data, error } = await estado.supabase.rpc("listar_links_visualizador");
  if (error) throw error;
  const agora = Date.now();
  const linhas = (data || []).map((link) => {
    const revogado = Boolean(link.revogado_em);
    const expirado = !revogado && new Date(link.expira_em).getTime() < agora;
    const situacao = revogado
      ? '<span class="situacao-inativo">Revogado</span>'
      : expirado
        ? '<span class="situacao-inativo">Expirado</span>'
        : '<span class="situacao-ativo">Ativo</span>';
    return `<tr>
      <td><strong>${escapeHtml(link.rotulo)}</strong><br>
          <span class="muted">por ${escapeHtml(link.criado_por_rotulo || "—")}</span></td>
      <td>${dataHora.format(new Date(link.criado_em))}</td>
      <td>${dataHora.format(new Date(link.expira_em))}</td>
      <td>${link.ultimo_acesso_em ? dataHora.format(new Date(link.ultimo_acesso_em)) : "—"}
          <br><span class="muted">${link.acessos} acesso(s)</span></td>
      <td>${situacao}</td>
      <td>${revogado || expirado ? "" :
        `<button class="button perigo pequeno" type="button" data-revogar="${link.id}">Revogar</button>`}</td>
    </tr>`;
  }).join("");
  byId("tabela-links").innerHTML =
    `<thead><tr><th>Rótulo</th><th>Criado em</th><th>Expira em</th>
     <th>Último acesso</th><th>Situação</th><th></th></tr></thead>
     <tbody>${linhas || '<tr><td colspan="6" class="empty">Nenhum link gerado ainda.</td></tr>'}</tbody>`;
}

async function gerarLink(evento) {
  evento.preventDefault();
  const rotulo = byId("link-rotulo").value.trim() || "Visualizador";
  const dias = Number(byId("link-dias").value) || 30;
  const { data, error } = await estado.supabase.rpc("gerar_link_visualizador", {
    p_rotulo: rotulo, p_dias: dias,
  });
  if (error) { announce(`Erro ao gerar link: ${error.message}`); return; }
  const registro = Array.isArray(data) ? data[0] : data;
  const url = `${location.origin}${location.pathname}#/ver/${registro.token}`;
  byId("link-gerado-url").value = url;
  byId("link-gerado").hidden = false;
  byId("link-gerado-url").select();
  announce("Link gerado. Copie agora: ele não será mostrado de novo.");
  await carregarLinks();
}

// ---------------------------------------------------------------------------
// Administração de usuários (Edge Function admin-usuarios)
// ---------------------------------------------------------------------------

async function chamarAdminUsuarios(corpo) {
  const { data, error } = await estado.supabase.functions.invoke("admin-usuarios", { body: corpo });
  if (error) {
    let mensagem = error.message;
    try {
      const detalhe = await error.context?.json();
      if (detalhe?.erro) mensagem = detalhe.erro;
    } catch { /* mantém a mensagem original */ }
    throw new Error(mensagem);
  }
  if (data?.erro) throw new Error(data.erro);
  return data;
}

async function carregarUsuarios() {
  const { data, error } = await estado.supabase
    .from("perfis")
    .select("id, matricula, nome, papel, ativo, trocar_senha, criado_em")
    .order("criado_em");
  if (error) throw error;
  const linhas = (data || []).map((u) => `<tr>
    <td><strong>${escapeHtml(u.nome)}</strong>${u.id === estado.perfil.id ? ' <span class="muted">(você)</span>' : ""}</td>
    <td>${escapeHtml(u.matricula)}</td>
    <td>${u.papel === "administrador" ? "Administrador" : "Editor"}</td>
    <td>${u.ativo ? '<span class="situacao-ativo">Ativo</span>' : '<span class="situacao-inativo">Desativado</span>'}
        ${u.trocar_senha ? '<br><span class="muted">senha temporária pendente</span>' : ""}</td>
    <td><div class="acoes-linha">
      <button class="button secondary pequeno" type="button" data-redefinir="${u.id}">Redefinir senha</button>
      ${u.id === estado.perfil.id ? "" : u.ativo
        ? `<button class="button perigo pequeno" type="button" data-desativar="${u.id}">Desativar</button>`
        : `<button class="button secondary pequeno" type="button" data-reativar="${u.id}">Reativar</button>`}
    </div></td>
  </tr>`).join("");
  byId("tabela-usuarios").innerHTML =
    `<thead><tr><th>Nome</th><th>Matrícula</th><th>Papel</th><th>Situação</th><th>Ações</th></tr></thead>
     <tbody>${linhas}</tbody>`;
}

async function criarUsuario(evento) {
  evento.preventDefault();
  const corpo = {
    acao: "criar",
    matricula: byId("usuario-matricula").value.trim(),
    nome: byId("usuario-nome-input").value.trim(),
    papel: byId("usuario-papel-input").value,
    senha_temporaria: byId("usuario-senha-input").value,
  };
  try {
    await chamarAdminUsuarios(corpo);
    announce(`Usuário ${corpo.nome} criado. Entregue a senha temporária pessoalmente.`);
    evento.target.reset();
    await carregarUsuarios();
  } catch (e) {
    announce(`Erro ao criar usuário: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Auditoria (só administrador)
// ---------------------------------------------------------------------------

const ROTULOS_ACAO = {
  login: "Login", logout: "Logout", senha_alterada: "Senha alterada",
  status_alterado: "Status alterado", status_criado: "Status criado",
  link_visualizador_criado: "Link criado", link_visualizador_revogado: "Link revogado",
  acesso_visualizador: "Acesso do visualizador", usuario_criado: "Usuário criado",
  usuario_desativado: "Usuário desativado", usuario_reativado: "Usuário reativado",
  senha_redefinida_pelo_admin: "Senha redefinida pelo admin",
  bases_insert: "Base criada", bases_update: "Base alterada", bases_delete: "Base excluída",
  perfis_insert: "Perfil criado", perfis_update: "Perfil alterado", perfis_delete: "Perfil excluído",
};

function detalheAuditoria(registro) {
  const d = registro.detalhes || {};
  if (registro.acao === "status_alterado") {
    const planilha = NOMES_PLANILHAS[COLUNAS.indexOf(d.planilha)] || d.planilha;
    return `${d.base || ""} · ${planilha} · ${MESES[(d.mes || 1) - 1]}/${d.ano}: ` +
      `${STATUS_LABEL[d.antes] || d.antes} → ${STATUS_LABEL[d.depois] || d.depois}`;
  }
  if (registro.acao === "acesso_visualizador") {
    return `Visualizou ${MESES[(d.mes || 1) - 1]}/${d.ano}`;
  }
  if (registro.acao === "link_visualizador_criado") {
    return `Rótulo: ${d.rotulo || ""} · expira em ${d.expira_em ? dataHora.format(new Date(d.expira_em)) : ""}`;
  }
  if (registro.acao === "usuario_criado") {
    return `${d.nome || ""} (${d.matricula || ""} · ${d.papel || ""})`;
  }
  const texto = JSON.stringify(d);
  return texto === "{}" ? "" : texto;
}

function auditoriaFiltrada() {
  const pessoa = normalize(byId("auditoria-pessoa").value.trim());
  const acao = byId("auditoria-acao").value;
  const de = byId("auditoria-de").value;
  const ate = byId("auditoria-ate").value;
  return estado.auditoria.filter((r) => {
    if (pessoa && !normalize(r.ator_rotulo).includes(pessoa)) return false;
    if (acao && r.acao !== acao) return false;
    const dia = r.criado_em.slice(0, 10);
    if (de && dia < de) return false;
    if (ate && dia > ate) return false;
    return true;
  });
}

function renderAuditoria() {
  const registros = auditoriaFiltrada();
  byId("auditoria-contagem").textContent =
    `${registros.length} registro(s)${estado.auditoria.length >= 1000 ? " (mostrando os 1.000 mais recentes)" : ""}`;
  const linhas = registros.map((r) => `<tr>
    <td>${dataHora.format(new Date(r.criado_em))}</td>
    <td>${escapeHtml(r.ator_rotulo)}</td>
    <td>${escapeHtml(ROTULOS_ACAO[r.acao] || r.acao)}</td>
    <td>${escapeHtml(detalheAuditoria(r))}</td>
  </tr>`).join("");
  byId("tabela-auditoria").innerHTML =
    `<thead><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Detalhe</th></tr></thead>
     <tbody>${linhas || '<tr><td colspan="4" class="empty">Nenhum registro com estes filtros.</td></tr>'}</tbody>`;
}

async function carregarAuditoria() {
  const { data, error } = await estado.supabase
    .from("auditoria")
    .select("id, ator_rotulo, acao, entidade, entidade_id, detalhes, criado_em")
    .order("criado_em", { ascending: false })
    .limit(1000);
  if (error) throw error;
  estado.auditoria = data || [];
  renderAuditoria();
}

function exportarAuditoriaCsv() {
  const registros = auditoriaFiltrada();
  const celula = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const linhas = [
    ["quando", "quem", "acao", "detalhe"].join(";"),
    ...registros.map((r) => [
      dataHora.format(new Date(r.criado_em)),
      r.ator_rotulo,
      ROTULOS_ACAO[r.acao] || r.acao,
      detalheAuditoria(r),
    ].map(celula).join(";")),
  ];
  const blob = new Blob(["\ufeff" + linhas.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `auditoria-bcs-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// Entrada no painel (equipe ou visualizador)
// ---------------------------------------------------------------------------

function prepararInterface() {
  const equipe = ehEquipe();
  byId("selo-visualizador").hidden = !estado.visualizador;
  byId("botao-sair").hidden = !equipe;
  byId("botao-senha").hidden = !equipe;
  byId("nav-links").hidden = !equipe;
  byId("nav-admin").hidden = !ehAdmin();
  byId("nav-auditoria").hidden = !ehAdmin();
  byId("nav-caption-gestao").hidden = !equipe;
  byId("sidebar-usuario").hidden = false;
  if (estado.visualizador) {
    byId("usuario-nome").textContent = estado.rotuloVisualizador || "Visualizador";
    byId("usuario-papel").textContent = "SOMENTE LEITURA";
  } else {
    byId("usuario-nome").textContent = estado.perfil.nome;
    byId("usuario-papel").textContent =
      `${estado.perfil.matricula} · ${estado.perfil.papel.toUpperCase()}`;
  }
  const filtro = byId("base-region");
  filtro.innerHTML = '<option value="">Todos os comandos</option>' +
    estado.comandos.map((c) => `<option value="${c.id}">${escapeHtml(c.nome)}</option>`).join("");
  montarSeletoresPeriodo();
}

async function entrarComoEquipe() {
  const { data, error } = await estado.supabase.rpc("meu_perfil");
  if (error) throw error;
  const perfil = Array.isArray(data) ? data[0] : data;
  if (!perfil) {
    await estado.supabase.auth.signOut();
    throw new Error("Seu usuário ainda não tem perfil no painel. Fale com o administrador.");
  }
  if (!perfil.ativo) {
    await estado.supabase.auth.signOut();
    throw new Error("Seu acesso está desativado. Fale com o administrador.");
  }
  estado.perfil = perfil;
  estado.visualizador = false;

  if (perfil.trocar_senha) {
    byId("senha-cancelar").hidden = true;
    mostrarTela("tela-senha");
    return;
  }
  await abrirPainelEquipe();
}

async function abrirPainelEquipe() {
  await carregarDadosEquipe();
  prepararInterface();
  mostrarTela("app");
  renderPainel();
  sincronizarHash();
}

async function carregarDadosVisualizador(token, ano, mes) {
  const { data, error } = await estado.supabase.functions.invoke("visualizador", {
    body: {
      token,
      ano: ano || undefined,
      mes: mes || undefined,
      // Trocar o mês na mesma visita não conta como novo acesso.
      registrar_acesso: !(ano && mes),
    },
  });
  if (error) {
    let mensagem = "Link inválido, expirado ou revogado.";
    try {
      const detalhe = await error.context?.json();
      if (detalhe?.erro) mensagem = `Acesso negado: ${detalhe.erro}.`;
    } catch { /* mantém a mensagem padrão */ }
    throw new Error(mensagem);
  }
  estado.comandos = data.comandos;
  estado.bases = data.bases;
  estado.status = new Map(data.status.map((s) => [s.base_id, s]));
  estado.ano = data.ano;
  estado.mes = data.mes;
  estado.mesExiste = data.status.length > 0;
  estado.rotuloVisualizador = data.rotulo;
  return data;
}

async function entrarComoVisualizador(token) {
  estado.visualizador = true;
  estado.tokenVisualizador = token;
  estado.perfil = null;
  await carregarDadosVisualizador(token);
  prepararInterface();
  mostrarTela("app");
  renderPainel();
  mostrarPagina("visao-geral", false);
}

// ---------------------------------------------------------------------------
// Login, senha e saída
// ---------------------------------------------------------------------------

async function fazerLogin(evento) {
  evento.preventDefault();
  const botao = byId("login-botao");
  const erro = byId("login-erro");
  erro.hidden = true;
  botao.disabled = true;
  botao.textContent = "Entrando…";
  try {
    const matricula = byId("login-matricula").value;
    const senha = byId("login-senha").value;
    const { error } = await estado.supabase.auth.signInWithPassword({
      email: emailTecnico(matricula),
      password: senha,
    });
    if (error) throw new Error("Matrícula ou senha incorretos.");
    await entrarComoEquipe();
    if (!estado.perfil?.trocar_senha) {
      estado.supabase.rpc("registrar_acesso", { p_acao: "login" }).then(() => {});
    }
  } catch (e) {
    erro.textContent = e.message;
    erro.hidden = false;
  } finally {
    botao.disabled = false;
    botao.textContent = "Entrar";
  }
}

async function salvarNovaSenha(evento) {
  evento.preventDefault();
  const nova = byId("senha-nova").value;
  const repete = byId("senha-repete").value;
  const erro = byId("senha-erro");
  erro.hidden = true;
  if (nova !== repete) {
    erro.textContent = "As senhas não conferem.";
    erro.hidden = false;
    return;
  }
  const { error } = await estado.supabase.auth.updateUser({ password: nova });
  if (error) {
    erro.textContent = `Não foi possível trocar a senha: ${error.message}`;
    erro.hidden = false;
    return;
  }
  await estado.supabase.rpc("registrar_acesso", { p_acao: "senha_alterada" });
  if (estado.perfil) estado.perfil.trocar_senha = false;
  evento.target.reset();
  announce("Senha alterada com sucesso.");
  await abrirPainelEquipe();
}

async function sair() {
  try { await estado.supabase.rpc("registrar_acesso", { p_acao: "logout" }); } catch { /* segue */ }
  await estado.supabase.auth.signOut();
  estado.perfil = null;
  location.hash = "";
  mostrarTela("tela-login");
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------

function ligarEventos() {
  byId("form-login").addEventListener("submit", fazerLogin);
  byId("form-senha").addEventListener("submit", salvarNovaSenha);
  byId("senha-cancelar").addEventListener("click", () => mostrarTela("app"));
  byId("botao-sair").addEventListener("click", sair);
  byId("botao-senha").addEventListener("click", () => {
    byId("senha-titulo").textContent = "Trocar minha senha";
    byId("senha-texto").textContent = "Defina uma nova senha para o seu acesso.";
    byId("senha-cancelar").hidden = false;
    mostrarTela("tela-senha");
  });

  document.addEventListener("click", (evento) => {
    const link = evento.target.closest("[data-page]");
    if (link) {
      evento.preventDefault();
      const pagina = link.dataset.page;
      if (location.hash !== `#${pagina}`) history.pushState(null, "", `#${pagina}`);
      mostrarPagina(pagina);
      return;
    }
    const chip = evento.target.closest("[data-base][data-coluna]");
    if (chip && podeEditar()) {
      alternarStatus(Number(chip.dataset.base), Number(chip.dataset.coluna), chip);
      return;
    }
    const copiar = evento.target.closest("[data-copiar]");
    if (copiar) {
      const campo = byId(`mensagem-${copiar.dataset.copiar}`);
      navigator.clipboard.writeText(campo.value)
        .then(() => announce("Mensagem copiada."))
        .catch(() => { campo.focus(); campo.select(); announce("Texto selecionado. Use a opção de copiar do dispositivo."); });
      return;
    }
    const revogar = evento.target.closest("[data-revogar]");
    if (revogar) {
      if (!confirm("Revogar este link? Quem tiver o link perde o acesso imediatamente.")) return;
      estado.supabase.rpc("revogar_link_visualizador", { p_id: revogar.dataset.revogar })
        .then(({ error }) => {
          if (error) announce(`Erro ao revogar: ${error.message}`);
          else { announce("Link revogado."); carregarLinks(); }
        });
      return;
    }
    const desativar = evento.target.closest("[data-desativar]");
    const reativar = evento.target.closest("[data-reativar]");
    const redefinir = evento.target.closest("[data-redefinir]");
    if (desativar || reativar) {
      const acao = desativar ? "desativar" : "reativar";
      const id = (desativar || reativar).dataset[acao];
      if (desativar && !confirm("Desativar este usuário? Ele perde o acesso imediatamente.")) return;
      chamarAdminUsuarios({ acao, usuario_id: id })
        .then(() => { announce(acao === "desativar" ? "Usuário desativado." : "Usuário reativado."); carregarUsuarios(); })
        .catch((e) => announce(`Erro: ${e.message}`));
      return;
    }
    if (redefinir) {
      const senha = prompt("Nova senha temporária (mínimo 8 caracteres). A pessoa troca no próximo acesso:");
      if (!senha) return;
      chamarAdminUsuarios({ acao: "redefinir_senha", usuario_id: redefinir.dataset.redefinir, senha_temporaria: senha })
        .then(() => { announce("Senha redefinida. Entregue a temporária pessoalmente."); carregarUsuarios(); })
        .catch((e) => announce(`Erro: ${e.message}`));
    }
  });

  window.addEventListener("popstate", sincronizarHash);
  window.addEventListener("hashchange", sincronizarHash);
  byId("base-search").addEventListener("input", renderBases);
  byId("base-region").addEventListener("change", renderBases);
  byId("periodo-mes").addEventListener("change", trocarPeriodo);
  byId("periodo-ano").addEventListener("change", trocarPeriodo);
  byId("botao-criar-mes").addEventListener("click", criarMes);
  byId("form-link").addEventListener("submit", gerarLink);
  byId("link-copiar").addEventListener("click", () => {
    const campo = byId("link-gerado-url");
    navigator.clipboard.writeText(campo.value)
      .then(() => announce("Link copiado."))
      .catch(() => { campo.focus(); campo.select(); announce("Link selecionado. Copie com o teclado."); });
  });
  byId("form-usuario").addEventListener("submit", criarUsuario);
  for (const id of ["auditoria-pessoa", "auditoria-acao", "auditoria-de", "auditoria-ate"]) {
    byId(id).addEventListener("input", renderAuditoria);
    byId(id).addEventListener("change", renderAuditoria);
  }
  byId("auditoria-exportar").addEventListener("click", exportarAuditoriaCsv);
}

// ---------------------------------------------------------------------------
// Abertura
// ---------------------------------------------------------------------------

async function iniciar() {
  ligarEventos();
  if (!configurado() || !window.supabase) {
    mostrarTela("tela-config");
    return;
  }
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.CGTD_CONFIG;
  estado.supabase = window.supabase.createClient(SUPABASE_URL.trim(), SUPABASE_ANON_KEY.trim());

  const hash = location.hash.slice(1);
  if (hash.startsWith("/ver/")) {
    const token = hash.slice("/ver/".length).trim();
    try {
      await entrarComoVisualizador(token);
    } catch (e) {
      mostrarTela("tela-login");
      const erro = byId("login-erro");
      erro.textContent = e.message;
      erro.hidden = false;
    }
    return;
  }

  const { data: sessao } = await estado.supabase.auth.getSession();
  if (sessao?.session) {
    try {
      await entrarComoEquipe();
      return;
    } catch {
      // Sessão inválida/expirada: cai para a tela de login.
    }
  }
  mostrarTela("tela-login");
}

document.addEventListener("DOMContentLoaded", iniciar);
