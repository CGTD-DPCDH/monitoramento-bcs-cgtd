#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Sincronização automática: planilhas das BCS (Google Drive) -> Supabase.

Lê as 39 planilhas da pasta "PLANILHAS BCS - MONITORAMENTO" (19 pastas
numeradas com Projetos + Ações de cada BCS e a planilha única de Visitas e
Reuniões na raiz), calcula o status de cada base/mês pelos critérios do
CGTD e faz upsert em public.status_mensal (visitas/projetos/acoes = 'O'
preenchido ou 'P' pendente). Nunca apaga dados; rodar de novo com as
mesmas planilhas produz o mesmo resultado (idempotente).

Critérios (definidos por Marcus/CGTD):
- Visitas: mês completo exige os 5 campos numéricos (residenciais,
  institucionais, comerciais, solidárias e reuniões) E a justificativa.
  0 conta como preenchido; branco é pendência. (Na planilha atual a
  coluna JUSTIFICATIVA só existe de setembro em diante; nos meses sem
  essa coluna, cobram-se apenas os 5 campos numéricos.)
- Projetos/Ações: linha em andamento (coluna "EM ANDAMENTO" = Sim e
  "CONCLUÍDO" diferente de Sim) sem lançamento numérico no mês (0 conta
  como lançamento) é pendência. Linha concluída não é cobrada. Nenhuma
  linha cadastrada é pendência de cadastro (regulariza com uma linha
  "NÃO SE APLICA" lançando 0). Status em branco numa linha não concluída
  é tratado como "em andamento" (cobrado), para não esconder pendência.
- Águas Claras (desativada) fica fora do placar: não é sincronizada.

Período sincronizado: de janeiro até o mês corrente (America/Bahia) do
ano corrente; em janeiro, inclui também dezembro do ano anterior
(fechamento). Meses futuros não são criados como pendência.

Uso no GitHub Actions (ver .github/workflows/sincronizar-planilhas.yml):
  GOOGLE_SERVICE_ACCOUNT_JSON  segredo: chave JSON da conta de serviço
  DRIVE_FOLDER_ID              variável (opcional): id da pasta no Drive
  SUPABASE_URL                 variável: Project URL do Supabase
  SUPABASE_SERVICE_ROLE_KEY    segredo: chave service_role (só aqui!)

Teste local sem acessar contas reais:
  python3 scripts/sincronizar-planilhas.py --dry-run --pasta-local PASTA
  (PASTA com arquivos .xlsx; classifica pelo nome: *visitas*, *projetos*,
   *acoes*. Com --ano/--meses dá para limitar o período conferido.)
"""

import argparse
import io
import json
import os
import re
import sys
import unicodedata
from datetime import datetime

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

PASTA_DRIVE_PADRAO = "1hpqX32BwtqsKG3vQEHWELwLkL4Pya57Q"  # PLANILHAS BCS - MONITORAMENTO

MESES = ["JANEIRO", "FEVEREIRO", "MARCO", "ABRIL", "MAIO", "JUNHO", "JULHO",
         "AGOSTO", "SETEMBRO", "OUTUBRO", "NOVEMBRO", "DEZEMBRO"]
CAMPOS_VISITAS = ["residenciais", "institucionais", "comerciais",
                  "solidárias", "reuniões"]

# id = public.bases.id (schema.sql); a numeração das pastas do Drive
# (1 CALABAR ... 19 BAIANÃO) segue a mesma ordem. aliases = nomes como
# aparecem nas planilhas/nomes de arquivo.
BASES = [
    (1, "Calabar", ["CALABAR"], True),
    (2, "Vale das Pedrinhas/Nordeste de Amaralina",
     ["VALE DAS PEDRINHAS", "NORDESTE DE AMARALINA", "NORDESTE"], True),
    (3, "Chapada", ["CHAPADA"], True),
    (4, "Santa Cruz", ["SANTA CRUZ"], True),
    (5, "Bairro da Paz", ["BAIRRO DA PAZ"], True),
    (6, "Rio Sena", ["RIO SENA"], True),
    (7, "Alto de Coutos", ["ALTO DE COUTOS", "FAZENDA COUTOS", "COUTOS"], True),
    (8, "Uruguai", ["URUGUAI"], True),
    (9, "São Caetano", ["SAO CAETANO"], True),
    (10, "Narandiba", ["NARANDIBA"], True),
    (11, "Águas Claras", ["AGUAS CLARAS"], False),  # desativada
    (12, "PHOC II/Camaçari", ["PHOC", "CAMACARI"], True),
    (13, "Itinga", ["ITINGA"], True),
    (14, "Rua Nova", ["RUA NOVA"], True),
    (15, "George Américo", ["GEORGE AMERICO"], True),
    (16, "Monte Cristo", ["MONTE CRISTO"], True),
    (17, "Nova Cidade", ["NOVA CIDADE"], True),
    (18, "Santa Luzia", ["SANTA LUZIA"], True),
    (19, "Baianão", ["BAIANAO"], True),
]
BASE_POR_ID = {b[0]: b for b in BASES}


def norm(texto):
    """Maiúsculas, sem acentos, espaços simples."""
    if texto is None:
        return ""
    texto = unicodedata.normalize("NFD", str(texto))
    texto = "".join(c for c in texto if unicodedata.combining(c) == 0)
    return re.sub(r"\s+", " ", texto).strip().upper()


def base_por_texto(texto):
    """Identifica a base por nome/alias contido no texto (o alias mais
    longo vence, para 'NORDESTE DE AMARALINA' não cair em outro)."""
    t = norm(texto)
    melhor, tamanho = None, -1
    for base_id, _nome, aliases, _ativa in BASES:
        for alias in aliases:
            if alias in t and len(alias) > tamanho:
                melhor, tamanho = base_id, len(alias)
    return melhor


def numero_preenchido(valor):
    """True se a célula tem número (0 conta). Branco/texto = False."""
    if isinstance(valor, bool):
        return False
    if isinstance(valor, (int, float)):
        return True
    if isinstance(valor, str) and valor.strip():
        try:
            float(valor.strip().replace(".", "").replace(",", "."))
            return True
        except ValueError:
            return False
    return False


def texto_preenchido(valor):
    return isinstance(valor, str) and bool(valor.strip())


def eh_sim(valor):
    return norm(valor).startswith("SIM")


# ---------------------------------------------------------------- planilhas

def abrir_xlsx(conteudo_bytes):
    import openpyxl
    return openpyxl.load_workbook(io.BytesIO(conteudo_bytes),
                                  data_only=True, read_only=True)


def achar_cabecalho_meses(ws):
    """Retorna (linha, {mes: coluna}) da linha com JANEIRO..DEZEMBRO."""
    for num, linha in enumerate(ws.iter_rows(min_row=1, max_row=30), start=1):
        colunas = {}
        for idx, celula in enumerate(linha, start=1):
            nome = norm(celula.value)
            if nome in MESES:
                colunas[MESES.index(nome) + 1] = idx
        if len(colunas) >= 10:
            return num, colunas
    raise ValueError("cabeçalho com os meses (JANEIRO..DEZEMBRO) não encontrado")


def calcular_visitas(conteudo):
    """{base_id: {mes: ('O'|'P', [motivos])}} da planilha única."""
    wb = abrir_xlsx(conteudo)
    ws = wb[wb.sheetnames[0]]
    linha_cab, col_mes = achar_cabecalho_meses(ws)
    # Coluna da justificativa: logo após os 5 campos, quando existir
    # (na planilha atual, de setembro em diante).
    cabecalho = {i: norm(c.value) for i, c in enumerate(
        next(ws.iter_rows(min_row=linha_cab, max_row=linha_cab)), start=1)}
    col_just = {mes: (col + 5 if cabecalho.get(col + 5) == "JUSTIFICATIVA"
                      else None)
                for mes, col in col_mes.items()}

    resultado = {}
    for linha in ws.iter_rows(min_row=linha_cab + 1):
        nome = linha[0].value if linha else None
        if norm(nome).startswith("TOTAL"):
            break
        base_id = base_por_texto(nome) if texto_preenchido(nome) else None
        if base_id is None:
            continue
        valores = {i: c.value for i, c in enumerate(linha, start=1)}
        por_mes = {}
        for mes, col in sorted(col_mes.items()):
            motivos = [campo for i, campo in enumerate(CAMPOS_VISITAS)
                       if not numero_preenchido(valores.get(col + i))]
            if col_just[mes] and not texto_preenchido(valores.get(col_just[mes])):
                motivos.append("justificativa")
            por_mes[mes] = ("P" if motivos else "O", motivos)
        resultado[base_id] = por_mes
    if not resultado:
        raise ValueError("nenhuma linha de BCS reconhecida na planilha de Visitas")
    return resultado


def calcular_projetos_acoes(conteudo):
    """({mes: ('O'|'P', [motivos])}, base_id_detectada|None, nº de linhas)."""
    wb = abrir_xlsx(conteudo)
    ws = wb[wb.sheetnames[0]]
    linha_cab, col_mes = achar_cabecalho_meses(ws)

    col_titulo = col_andamento = col_concluido = col_bcs = None
    for r in range(max(1, linha_cab - 1), linha_cab + 3):
        for idx, celula in enumerate(
                next(ws.iter_rows(min_row=r, max_row=r)), start=1):
            nome = norm(celula.value)
            if nome.startswith("TITULO"):
                col_titulo = idx
            elif nome == "BCS":
                col_bcs = idx
            elif "EM ANDAMENTO" in nome:
                col_andamento = idx
            elif "CONCLUIDO" in nome:
                col_concluido = idx
    if col_titulo is None:
        raise ValueError("coluna TÍTULO não encontrada")

    linhas = []          # (título, cobrada?, {mes: preenchido?})
    bases_vistas = {}
    for linha in ws.iter_rows(min_row=linha_cab + 2):
        valores = {i: c.value for i, c in enumerate(linha, start=1)}
        titulo = valores.get(col_titulo)
        if not texto_preenchido(titulo):
            continue
        if norm(titulo).startswith(("TOTAL", "LEGENDA")):
            continue
        if col_bcs and texto_preenchido(valores.get(col_bcs)):
            bid = base_por_texto(valores.get(col_bcs))
            if bid:
                bases_vistas[bid] = bases_vistas.get(bid, 0) + 1
        concluida = eh_sim(valores.get(col_concluido)) if col_concluido else False
        andamento = valores.get(col_andamento) if col_andamento else None
        # Cobrada: não concluída e (em andamento = Sim ou status em branco).
        cobrada = (not concluida) and (eh_sim(andamento)
                                       or not texto_preenchido(andamento))
        meses = {mes: numero_preenchido(valores.get(col))
                 for mes, col in col_mes.items()}
        linhas.append((str(titulo).strip(), cobrada, meses))

    base_id = max(bases_vistas, key=bases_vistas.get) if bases_vistas else None
    por_mes = {}
    for mes in sorted(col_mes):
        if not linhas:
            por_mes[mes] = ("P", ["sem nenhuma linha cadastrada"])
            continue
        motivos = [f"sem lançamento: {titulo}"
                   for titulo, cobrada, meses in linhas
                   if cobrada and not meses.get(mes)]
        por_mes[mes] = ("P" if motivos else "O", motivos)
    return por_mes, base_id, len(linhas)


# ------------------------------------------------------------------- fontes

def classificar(nome_arquivo):
    n = norm(nome_arquivo)
    if "VISITAS" in n:
        return "visitas"
    if "PROJETO" in n:
        return "projetos"
    if "ACOES" in n or "ACAO" in n:
        return "acoes"
    return None


def coletar_local(pasta):
    """Arquivos .xlsx de uma pasta local (teste). Retorna dict de fontes."""
    fontes = {"visitas": None, "projetos": {}, "acoes": {}}
    for nome in sorted(os.listdir(pasta)):
        if not nome.lower().endswith((".xlsx", ".xlsm")):
            continue
        tipo = classificar(nome)
        if not tipo:
            print(f"  aviso: ignorando arquivo não reconhecido: {nome}")
            continue
        with open(os.path.join(pasta, nome), "rb") as fh:
            conteudo = fh.read()
        if tipo == "visitas":
            fontes["visitas"] = (nome, conteudo)
        else:
            fontes[tipo][base_por_texto(nome)] = (nome, conteudo)
    return fontes


def coletar_drive(pasta_id, chave_json):
    """Baixa os 39 xlsx da pasta do Drive com a conta de serviço."""
    import requests
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2 import service_account

    info = json.loads(chave_json)
    credenciais = service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/drive.readonly"])
    credenciais.refresh(GoogleRequest())
    cab = {"Authorization": f"Bearer {credenciais.token}"}
    api = "https://www.googleapis.com/drive/v3/files"

    def listar(pai):
        itens, pagina = [], None
        while True:
            params = {"q": f"'{pai}' in parents and trashed = false",
                      "fields": "nextPageToken,files(id,name,mimeType)",
                      "pageSize": 200, "supportsAllDrives": "true",
                      "includeItemsFromAllDrives": "true"}
            if pagina:
                params["pageToken"] = pagina
            resp = requests.get(api, headers=cab, params=params, timeout=60)
            resp.raise_for_status()
            dados = resp.json()
            itens.extend(dados.get("files", []))
            pagina = dados.get("nextPageToken")
            if not pagina:
                return itens

    def baixar(item):
        if item["mimeType"] == "application/vnd.google-apps.spreadsheet":
            url = f"{api}/{item['id']}/export"
            params = {"mimeType": "application/vnd.openxmlformats-officedocument"
                                  ".spreadsheetml.sheet"}
        else:
            url, params = f"{api}/{item['id']}", {"alt": "media"}
        resp = requests.get(url, headers=cab, params=params, timeout=120)
        resp.raise_for_status()
        return resp.content

    fontes = {"visitas": None, "projetos": {}, "acoes": {}}
    faltando = []
    raiz = listar(pasta_id)
    for item in raiz:
        if item["mimeType"] != "application/vnd.google-apps.folder" \
                and classificar(item["name"]) == "visitas":
            fontes["visitas"] = (item["name"], baixar(item))
    if fontes["visitas"] is None:
        faltando.append("planilha de Visitas e Reuniões na raiz da pasta")

    pastas = {}
    for item in raiz:
        if item["mimeType"] == "application/vnd.google-apps.folder":
            m = re.match(r"\s*(\d{1,2})\b", item["name"])
            base_id = int(m.group(1)) if m else base_por_texto(item["name"])
            if base_id in BASE_POR_ID:
                pastas[base_id] = item
    for base_id, nome, _aliases, _ativa in BASES:
        pasta = pastas.get(base_id)
        if pasta is None:
            faltando.append(f"pasta da BCS {nome} (nº {base_id})")
            continue
        for item in listar(pasta["id"]):
            tipo = classificar(item["name"])
            if tipo in ("projetos", "acoes"):
                fontes[tipo][base_id] = (item["name"], baixar(item))
        for tipo in ("projetos", "acoes"):
            if base_id not in fontes[tipo]:
                faltando.append(f"planilha de {tipo} da BCS {nome}")
    if faltando:
        raise SystemExit("ERRO: arquivos faltando no Drive:\n  - "
                         + "\n  - ".join(faltando)
                         + "\nNada foi gravado no Supabase.")
    return fontes


# ------------------------------------------------------------------ supabase

def gravar_supabase(linhas):
    import requests
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    chave = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not chave:
        raise SystemExit("ERRO: defina SUPABASE_URL (variável) e "
                         "SUPABASE_SERVICE_ROLE_KEY (segredo) no GitHub Actions.")
    resp = requests.post(
        f"{url}/rest/v1/status_mensal",
        params={"on_conflict": "base_id,ano,mes"},
        headers={"apikey": chave, "Authorization": f"Bearer {chave}",
                 "Content-Type": "application/json",
                 "Prefer": "resolution=merge-duplicates,return=minimal"},
        json=linhas, timeout=60)
    if resp.status_code not in (200, 201, 204):
        raise SystemExit(f"ERRO ao gravar no Supabase: HTTP {resp.status_code} "
                         f"{resp.text[:500]}")
    print(f"Supabase: {len(linhas)} linha(s) de status_mensal gravadas "
          f"(upsert, sem apagar nada).")


# ---------------------------------------------------------------------- main

def periodos(args):
    agora = datetime.now(ZoneInfo("America/Bahia")) if ZoneInfo else datetime.now()
    ano = args.ano or agora.year
    if args.meses:
        meses = [int(m) for m in args.meses.split(",") if m.strip()]
        return [(ano, m) for m in meses]
    if ano < agora.year:
        return [(ano, m) for m in range(1, 13)]
    if ano > agora.year:
        return []
    lista = [(ano, m) for m in range(1, agora.month + 1)]
    if agora.month == 1:  # fechamento de dezembro do ano anterior
        lista.insert(0, (ano - 1, 12))
    return lista


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[2])
    parser.add_argument("--dry-run", action="store_true",
                        help="só imprime o que faria; não grava no Supabase")
    parser.add_argument("--pasta-local",
                        help="lê os .xlsx desta pasta em vez do Google Drive")
    parser.add_argument("--ano", type=int, help="ano de referência (padrão: atual)")
    parser.add_argument("--meses", help="meses separados por vírgula, ex.: 11,12")
    args = parser.parse_args()

    if args.pasta_local:
        print(f"Lendo planilhas da pasta local: {args.pasta_local}")
        fontes = coletar_local(args.pasta_local)
    else:
        chave = os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON", "")
        if not chave:
            raise SystemExit("ERRO: segredo GOOGLE_SERVICE_ACCOUNT_JSON não "
                             "configurado (veja o README).")
        pasta_id = os.environ.get("DRIVE_FOLDER_ID") or PASTA_DRIVE_PADRAO
        print(f"Lendo planilhas do Google Drive (pasta {pasta_id})...")
        fontes = coletar_drive(pasta_id, chave)

    visitas = {}
    if fontes["visitas"]:
        nome, conteudo = fontes["visitas"]
        print(f"Visitas: {nome}")
        visitas = calcular_visitas(conteudo)
    else:
        print("  aviso: planilha de Visitas não encontrada nesta fonte.")

    calculados = {"projetos": {}, "acoes": {}}
    for tipo in ("projetos", "acoes"):
        for chave_base, (nome, conteudo) in sorted(
                fontes[tipo].items(), key=lambda kv: (kv[0] is None, kv[0])):
            por_mes, detectada, n_linhas = calcular_projetos_acoes(conteudo)
            base_id = chave_base or detectada
            if base_id is None:
                print(f"  aviso: não identifiquei a BCS de {nome}; ignorando.")
                continue
            print(f"{tipo.capitalize()}: {nome} -> BCS "
                  f"{BASE_POR_ID[base_id][1]} ({n_linhas} linha(s) cadastrada(s))")
            calculados[tipo][base_id] = por_mes

    periodos_lista = periodos(args)
    if not periodos_lista:
        raise SystemExit("ERRO: nenhum período para sincronizar.")
    print("Períodos: " + ", ".join(f"{m:02d}/{a}" for a, m in periodos_lista))

    linhas, incompletas = [], 0
    for ano, mes in periodos_lista:
        print(f"\n== {mes:02d}/{ano} ==")
        for base_id, nome, _aliases, ativa in BASES:
            if not ativa:
                continue
            status, motivos_todos, faltou_fonte = {}, [], False
            for campo, fonte in (("visitas", visitas),
                                 ("projetos", calculados["projetos"]),
                                 ("acoes", calculados["acoes"])):
                if base_id in fonte and mes in fonte[base_id]:
                    status[campo], motivos = fonte[base_id][mes]
                    motivos_todos += [f"{campo}: {m}" for m in motivos]
                else:
                    status[campo], faltou_fonte = "?", True
            resumo = (f"  {nome:<42} V={status['visitas']} "
                      f"P={status['projetos']} A={status['acoes']}")
            if motivos_todos:
                resumo += "  | " + "; ".join(motivos_todos)
            print(resumo)
            if faltou_fonte:
                incompletas += 1
                continue
            linhas.append({"base_id": base_id, "ano": ano, "mes": mes,
                           "visitas": status["visitas"],
                           "projetos": status["projetos"],
                           "acoes": status["acoes"]})

    if incompletas:
        msg = (f"{incompletas} base(s)/mês sem alguma planilha-fonte; "
               "essas linhas NÃO foram gravadas.")
        if not args.pasta_local:
            raise SystemExit(f"ERRO: {msg} Nada foi gravado.")
        print(f"\nAviso (modo local/parcial): {msg}")

    if args.dry_run:
        print(f"\n[dry-run] Gravaria {len(linhas)} linha(s) em status_mensal:")
        for linha in linhas:
            print("  " + json.dumps(linha, ensure_ascii=False))
        print("[dry-run] Nada foi gravado.")
        return
    if not linhas:
        raise SystemExit("ERRO: nenhuma linha completa para gravar.")
    gravar_supabase(linhas)
    print("Sincronização concluída.")


if __name__ == "__main__":
    main()
