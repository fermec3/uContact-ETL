"""Coleta do uContact para o painel Atendimento Geus (incremental).

Cada execução busca só os dias que podem ter mudado e SUBSTITUI as linhas desses
dias nos CSV (upsert por dia): rodar de novo nunca duplica nada e os outros dias
ficam como estavam.

Uso:
    python3 coleta.py                 -> execução incremental (agendada a cada 15 min):
                                         hoje parcial (00:00 até agora),
                                         ontem completo nas primeiras horas do dia,
                                         e 1x por dia os últimos 3 dias fechados
    python3 coleta.py --dias 7        -> refaz os últimos 7 dias fechados
    python3 coleta.py --mes 2026-11   -> carga completa de um mês (até ontem)
    python3 coleta.py --simular       -> coleta e mostra o resultado, sem gravar nada
    python3 coleta.py --sem-horario   -> não busca o detalhe por horário

Arquivos gravados (mesmo formato de antes, separador ;):
    por_atendente_AAAA-MM.csv          data, login, ligacoes_recebidas, conversas_finalizadas
    por_atendente_horario_AAAA-MM.csv  data, hora, login, ligacoes_recebidas, conversas_finalizadas
                                       (faixas de 15 min; hora = início da faixa; faixas zeradas não entram)
    meses.csv, ultima_atualizacao.csv
    estado_coleta.json                 controle interno (não é servido ao navegador)

Credenciais (nunca gravadas em arquivo do painel):
    - agendado: variáveis de ambiente UCONTACT_URL_BASE e UCONTACT_CHAVE
    - na mão:   se as variáveis não existirem, o script pergunta (a chave não aparece na tela)
"""
import argparse
import calendar
import csv
import getpass
import json
import logging
import logging.handlers
import os
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib import request, error

# Os arquivos ficam ao lado deste script, não importa de onde o agendador o chame.
PASTA = Path(__file__).resolve().parent
COLUNAS = ["data", "login", "ligacoes_recebidas", "conversas_finalizadas"]
COLUNAS_HORA = ["data", "hora", "login", "ligacoes_recebidas", "conversas_finalizadas"]
DIAS_REVISAO = 3        # dias fechados refeitos 1x por dia (pega ajustes feitos depois da meia-noite)
HORAS_FECHAR_ONTEM = 3  # até esta hora, cada execução também refaz ontem inteiro (margem da virada do dia)
INTERVALO_MIN = 15      # faixa do detalhe por horário (a API aceita 15, 30 ou 60)
ARQ_ESTADO = PASTA / "estado_coleta.json"
ARQ_LOG = PASTA / "coleta.log"
ARQ_TRAVA = PASTA / ".coleta.lock"

log = logging.getLogger("coleta")


class ErroColeta(Exception):
    """Falha que interrompe a coleta sem gravar nada."""


def fuso_local():
    """Fuso da operação (America/Bahia, UTC-3). Não depende do relógio do servidor (que está em UTC)."""
    nome = os.environ.get("GEUS_FUSO", "America/Bahia")
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(nome)
    except Exception:
        # Sem base de fusos instalada: Bahia não tem horário de verão, então UTC-3 fixo é equivalente.
        return timezone(timedelta(hours=-3), "UTC-03")


FUSO = fuso_local()


def configurar_log(simular):
    log.setLevel(logging.INFO)
    formato = logging.Formatter("%(asctime)s %(levelname)-7s %(message)s", "%Y-%m-%d %H:%M:%S")
    tela = logging.StreamHandler(sys.stdout)
    tela.setFormatter(formato)
    log.addHandler(tela)
    if not simular:
        try:
            arquivo = logging.handlers.RotatingFileHandler(ARQ_LOG, maxBytes=1_000_000, backupCount=5, encoding="utf-8")
            arquivo.setFormatter(formato)
            log.addHandler(arquivo)
        except OSError as falha:
            log.warning("Não consegui abrir %s (%s); registrando só na tela.", ARQ_LOG.name, falha)


# ---------- API ----------

def espera_retry_after(cabecalho):
    """Segundos pedidos pelo cabeçalho HTTP Retry-After (número ou data), ou None."""
    if not cabecalho:
        return None
    try:
        return max(0, int(cabecalho))
    except ValueError:
        pass
    try:
        alvo = parsedate_to_datetime(cabecalho)
        return max(0, int((alvo - datetime.now(alvo.tzinfo)).total_seconds()))
    except (TypeError, ValueError):
        return None


# Verificações de autenticação e conexão com a API
def buscar_json(url, chave, tentativas=4):
    pedido = request.Request(url, headers={"Authorization": "Basic " + chave})
    ultimo = "sem detalhes"
    for tentativa in range(1, tentativas + 1):
        espera = 5 * tentativa
        try:
            with request.urlopen(pedido, timeout=30) as resposta:
                texto = resposta.read().decode("utf-8")
            return json.loads(texto)
        except error.HTTPError as falha:
            if falha.code in (401, 403):
                raise ErroColeta("Erro de autenticação. Verifique a chave da API.")
            if falha.code == 404:
                raise ErroColeta("Erro 404: URL não encontrada. Verifique a URL base.")
            if falha.code == 429:                    # limite de requisições: espera e tenta de novo
                ultimo = "erro 429 (limite de requisições)"
                pedida = espera_retry_after(falha.headers.get("Retry-After"))
                if pedida is not None:
                    espera = min(pedida, 300)
            elif falha.code < 500:
                raise ErroColeta(f"A API respondeu com o erro {falha.code}.")
            else:
                ultimo = f"erro {falha.code}"          # 5xx: pode ser passageiro, tenta de novo
        except (error.URLError, TimeoutError, ConnectionError):
            ultimo = "sem conexão"                  # rede instável: tenta de novo
        except ValueError:
            raise ErroColeta("A API devolveu uma resposta que não é JSON.")
        if tentativa < tentativas:
            log.warning("Tentativa %d de %d falhou (%s); nova tentativa em %d s.", tentativa, tentativas, ultimo, espera)
            time.sleep(espera)
    raise ErroColeta(f"A API não respondeu ({ultimo}) depois de {tentativas} tentativas.")


def dias_do_mes(ano, mes):
    quantidade = calendar.monthrange(ano, mes)[1]
    return [date(ano, mes, numero) for numero in range(1, quantidade + 1)]


def dias_fechados(hoje, quantidade):
    """Os últimos `quantidade` dias fechados, em ordem. O último é ontem."""
    ontem = hoje - timedelta(days=1)
    return [ontem - timedelta(days=i) for i in reversed(range(quantidade))]


def buscar_dia(base_url, chave, logins, dia, de="00:00", ate="23:59", intervalo=None):
    texto_dia = dia.isoformat()
    parametros = (f"?from={texto_dia}%20{de}&to={texto_dia}%20{ate}"
                  "&agents=" + ",".join(logins) +
                  "&metrics=inCalls,finishedSmsInteractions")
    if intervalo:
        parametros += f"&interval={intervalo}"
    url = base_url + "/Integra/resources/WFMApi/agents" + parametros
    return buscar_json(url, chave)


def buscar_dia_campanha(base_url, chave, campanha, dia):
    texto_dia = dia.isoformat()
    parametros = (f"?from={texto_dia}%2000:00&to={texto_dia}%2023:59"
                  f"&campaigns=sms-{campanha}")
    url = base_url + "/Integra/resources/WFMApi/campaigns" + parametros
    return buscar_json(url, chave)


# ---------- leitura das respostas ----------

def metricas(item):
    try:
        dados = item["data"]
        return int(dados["inCalls"]), int(dados["finishedSmsInteractions"])
    except (KeyError, TypeError, ValueError):
        raise ErroColeta("A API devolveu um item sem inCalls/finishedSmsInteractions; nada foi gravado.")


def linhas_do_dia(dia, dados):
    """Resposta sem interval -> 1 linha por atendente. Duplicata = formato inesperado: aborta."""
    if not isinstance(dados, list):
        raise ErroColeta("A API devolveu um formato inesperado (esperava uma lista); nada foi gravado.")
    linhas, vistos = [], set()
    for item in dados:
        login = str(item.get("agent", "")).strip() if isinstance(item, dict) else ""
        if not login:
            raise ErroColeta("A API devolveu um item sem 'agent'; nada foi gravado.")
        if login.lower() in vistos:
            raise ErroColeta(f"A API devolveu mais de uma linha para {login} em {dia} "
                             "(a resposta parece dividida em faixas de horário); nada foi gravado.")
        vistos.add(login.lower())
        lig, conv = metricas(item)
        linhas.append({"data": dia.isoformat(), "login": login,
                       "ligacoes_recebidas": lig, "conversas_finalizadas": conv})
    return linhas


def linhas_por_horario(dia, dados, rotulo):
    """Resposta com interval -> 1 linha por atendente por faixa. `rotulo`: a API marca a faixa pelo
    'inicio' ou pelo 'fim'. Guardamos sempre o início. Faixas zeradas não são gravadas."""
    if not isinstance(dados, list):
        raise ErroColeta("A API devolveu um formato inesperado no detalhe por horário; nada foi gravado.")
    passo = timedelta(minutes=INTERVALO_MIN)
    linhas, vistos = [], set()
    for item in dados:
        if not isinstance(item, dict) or not str(item.get("agent", "")).strip():
            raise ErroColeta("A API devolveu uma faixa sem 'agent'; nada foi gravado.")
        try:
            marca = datetime.strptime(str(item.get("date", "")).strip()[:16], "%Y-%m-%d %H:%M")
        except ValueError:
            raise ErroColeta(f"A API devolveu uma faixa com data inválida ({item.get('date')!r}); nada foi gravado.")
        inicio = marca - passo if rotulo == "fim" else marca
        if inicio.date() != dia:
            raise ErroColeta(f"A API devolveu uma faixa fora do dia pedido ({item.get('date')}); nada foi gravado.")
        if inicio.minute % INTERVALO_MIN:
            raise ErroColeta(f"Faixa fora da grade de {INTERVALO_MIN} min ({item.get('date')}); nada foi gravado.")
        login = str(item["agent"]).strip()
        hora = inicio.strftime("%H:%M")
        chave_linha = (hora, login.lower())
        if chave_linha in vistos:
            raise ErroColeta(f"Faixa repetida para {login} às {hora} em {dia}; nada foi gravado.")
        vistos.add(chave_linha)
        lig, conv = metricas(item)
        if lig == 0 and conv == 0:
            continue
        linhas.append({"data": dia.isoformat(), "hora": hora, "login": login,
                       "ligacoes_recebidas": lig, "conversas_finalizadas": conv})
    return linhas


def descobrir_rotulo(base_url, chave, logins, hoje):
    """Descobre se a API marca cada faixa pelo início ou pelo fim. Pede 1 hora (10:00 a 10:59) com
    interval=60 em dias recentes com movimento: a faixa volta marcada 10:00 (início) ou 11:00 (fim)."""
    for atras in range(1, 8):
        dia = hoje - timedelta(days=atras)
        dados = buscar_dia(base_url, chave, logins, dia, "10:00", "10:59", intervalo=60)
        if not isinstance(dados, list):
            return None
        marcas = {str(i.get("date", ""))[:16] for i in dados if isinstance(i, dict)}
        if not marcas:
            continue
        if marcas == {f"{dia.isoformat()} 10:00"}:
            return "inicio"
        if marcas == {f"{dia.isoformat()} 11:00"}:
            return "fim"
        log.warning("Detalhe por horário: marcas inesperadas na sondagem (%s).", ", ".join(sorted(marcas)))
        return None
    return None


# ---------- arquivos ----------

# Lê os atendentes de um arquivo CSV e retorna uma lista de dicionários
def ler_atendentes(caminho):
    try:
        with open(caminho, newline="", encoding="utf-8-sig") as arquivo:
            linhas = list(csv.DictReader(arquivo))
    except FileNotFoundError:
        raise ErroColeta(f"Arquivo {caminho} não encontrado.")
    return [linha for linha in linhas if linha["incluir"].strip().lower() == "sim"]


def gravar_tmp(caminho, linhas, colunas):
    """Grava o conteúdo num .tmp ao lado do arquivo final e devolve o caminho do .tmp."""
    caminho = Path(caminho)
    temporario = caminho.with_name(caminho.name + ".tmp")
    with open(temporario, "w", newline="", encoding="utf-8-sig") as arquivo:
        escritor = csv.DictWriter(arquivo, fieldnames=colunas, delimiter=";")
        escritor.writeheader()
        escritor.writerows(linhas)
    return temporario


def gravar_varios(arquivos):
    """Grava todos os .tmp primeiro e só então troca pelos finais, para o painel nunca ler
    um arquivo pela metade e uma falha de disco no meio não deixar nada misturado."""
    prontos = []
    try:
        for caminho, linhas, colunas in arquivos:
            prontos.append((gravar_tmp(caminho, linhas, colunas), Path(caminho)))
    except PermissionError as falha:
        for tmp, _ in prontos:
            tmp.unlink(missing_ok=True)
        raise ErroColeta(f"Sem permissão para gravar ({falha}). Feche o arquivo se ele estiver aberto no Excel.")
    except OSError:
        for tmp, _ in prontos:
            tmp.unlink(missing_ok=True)
        raise
    for tmp, final in prontos:
        os.replace(tmp, final)


# Mantido para quem chama a função antiga.
def gravar_csv(caminho, linhas, colunas):
    gravar_varios([(caminho, linhas, colunas)])


def ler_mes(caminho):
    """Linhas já gravadas de um mês (lista vazia se o arquivo ainda não existe)."""
    try:
        with open(caminho, newline="", encoding="utf-8-sig") as arquivo:
            return list(csv.DictReader(arquivo, delimiter=";"))
    except FileNotFoundError:
        return []


def mesclar(existentes, novas, datas_refeitas, colunas_chave=("data", "login")):
    """Upsert por dia: troca as linhas dos dias refeitos pelas novas; o resto fica como estava.
    Depois confere que não sobrou nenhuma chave repetida."""
    refeitas = {d.isoformat() for d in datas_refeitas}
    mantidas = [l for l in existentes if l["data"] not in refeitas]
    todas = mantidas + novas
    chaves = [tuple(str(l[c]).lower() for c in colunas_chave) for l in todas]
    if len(chaves) != len(set(chaves)):
        raise ErroColeta("A mescla geraria linhas repetidas; nada foi gravado.")
    todas.sort(key=lambda l: tuple(str(l[c]).lower() for c in colunas_chave))
    return todas


def listar_meses():
    return sorted(re.fullmatch(r"por_atendente_(\d{4}-\d{2})\.csv", p.name).group(1)
                  for p in PASTA.glob("por_atendente_*.csv")
                  if re.fullmatch(r"por_atendente_\d{4}-\d{2}\.csv", p.name))


def ler_estado():
    try:
        return json.loads(ARQ_ESTADO.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}


def gravar_estado(estado):
    tmp = ARQ_ESTADO.with_name(ARQ_ESTADO.name + ".tmp")
    tmp.write_text(json.dumps(estado, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, ARQ_ESTADO)


class Trava:
    """Impede duas coletas ao mesmo tempo (o cron pode disparar com a anterior ainda rodando)."""

    def __init__(self, caminho):
        self.caminho, self.arquivo = caminho, None

    def __enter__(self):
        self.arquivo = open(self.caminho, "a+")
        try:
            import fcntl
        except ImportError:          # Windows (só para testes locais): sem trava
            return self
        try:
            fcntl.flock(self.arquivo.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.arquivo.close()
            raise ErroColeta("Outra coleta ainda está rodando; esta execução foi pulada.")
        return self

    def __exit__(self, *_):
        self.arquivo.close()


# ---------- execução ----------

def ler_credenciais():
    base_url = os.environ.get("UCONTACT_URL_BASE", "").strip().rstrip("/")
    chave = os.environ.get("UCONTACT_CHAVE", "").strip()
    interativo = sys.stdin.isatty()
    if not base_url:
        if not interativo:
            raise ErroColeta("Defina a variável de ambiente UCONTACT_URL_BASE.")
        base_url = input("URL base: ").strip().rstrip("/")
    if not base_url.startswith("https://"):
        raise ErroColeta("A URL base precisa começar com https://")
    if not chave:
        if not interativo:
            raise ErroColeta("Defina a variável de ambiente UCONTACT_CHAVE.")
        chave = getpass.getpass("Chave da API: ").strip()
    if not chave:
        raise ErroColeta("A chave da API está vazia.")
    return base_url, chave


def escolher_dias(args, agora, estado):
    """Lista de (dia, parcial). Parcial = hoje, buscado de 00:00 até agora."""
    hoje = agora.date()
    if args.mes:
        if not re.fullmatch(r"\d{4}-\d{2}", args.mes):
            raise ErroColeta("Use --mes no formato AAAA-MM, por exemplo 2026-11.")
        ano, mes = int(args.mes[:4]), int(args.mes[5:])
        if not 1 <= mes <= 12:
            raise ErroColeta("Mês inválido em --mes.")
        ontem = hoje - timedelta(days=1)
        dias = [d for d in dias_do_mes(ano, mes) if d <= ontem]
        if not dias:
            raise ErroColeta("Esse mês ainda não tem nenhum dia fechado.")
        return [(d, False) for d in dias], False
    if args.dias is not None:
        if args.dias < 1 or args.dias > 62:
            raise ErroColeta("--dias precisa estar entre 1 e 62.")
        return [(d, False) for d in dias_fechados(hoje, args.dias)], False
    # Execução incremental
    fechados = set()
    if agora.hour < HORAS_FECHAR_ONTEM:
        fechados.add(hoje - timedelta(days=1))
    revisar = estado.get("revisao_diaria") != hoje.isoformat()
    if revisar:
        fechados.update(dias_fechados(hoje, DIAS_REVISAO))
    dias = [(d, False) for d in sorted(fechados)]
    if agora.hour or agora.minute >= INTERVALO_MIN:   # nos primeiros minutos do dia ainda não há o que buscar
        dias.append((hoje, True))
    if not dias:
        dias = [(hoje - timedelta(days=1), False)]
    return dias, revisar


def main(argv=None, agora=None):
    parser = argparse.ArgumentParser(description="Coleta incremental do uContact para o painel")
    parser.add_argument("--dias", type=int, help="refaz os últimos N dias fechados")
    parser.add_argument("--mes", help="carga completa de um mês, formato AAAA-MM (até ontem)")
    parser.add_argument("--simular", action="store_true", help="coleta e mostra o resultado, sem gravar")
    parser.add_argument("--sem-horario", action="store_true", help="não busca o detalhe por horário")
    args = parser.parse_args(argv)
    if args.mes and args.dias is not None:
        parser.error("use --mes ou --dias, não os dois")
    if not log.handlers:
        configurar_log(args.simular)
    try:
        with Trava(ARQ_TRAVA):
            executar(args, agora or datetime.now(FUSO))
        return 0
    except ErroColeta as falha:
        log.error("%s", falha)
        return 1
    except KeyboardInterrupt:
        log.error("Interrompida pelo usuário; nada foi gravado.")
        return 1


def executar(args, agora):
    inicio = time.monotonic()
    estado = ler_estado()
    base_url, chave = ler_credenciais()
    atendentes = ler_atendentes(PASTA / "atendentes.csv")
    logins = [a["login"].strip() for a in atendentes]
    if not logins:
        raise ErroColeta("Nenhuma atendente com incluir = sim em atendentes.csv.")

    dias, revisao = escolher_dias(args, agora, estado)
    modo = f"mês {args.mes}" if args.mes else f"{args.dias} dias" if args.dias else "incremental"
    log.info("Início (%s%s): %d dia(s), %s a %s.", modo, ", simulação" if args.simular else "",
             len(dias), dias[0][0], dias[-1][0])

    # Detalhe por horário: só com a marcação das faixas confirmada (uma sondagem na 1ª vez).
    rotulo = None
    if not args.sem_horario:
        rotulo = os.environ.get("UCONTACT_ROTULO_FAIXA") or estado.get("rotulo_faixa")
        if rotulo not in ("inicio", "fim"):
            rotulo = descobrir_rotulo(base_url, chave, logins, agora.date())
            if rotulo:
                log.info("Detalhe por horário: a API marca cada faixa pelo %s.", rotulo)
                estado["rotulo_faixa"] = rotulo
            else:
                log.warning("Detalhe por horário: não consegui confirmar como a API marca as faixas; "
                            "só os totais por dia serão atualizados nesta execução.")

    # 1) Busca tudo antes de gravar: se a API falhar no meio, nenhum arquivo muda.
    coletas = []
    for dia, parcial in dias:
        ate = agora.strftime("%H:%M") if parcial else "23:59"
        diario = linhas_do_dia(dia, buscar_dia(base_url, chave, logins, dia, "00:00", ate))
        horario = None
        if rotulo:
            time.sleep(0.5)
            horario = linhas_por_horario(dia, buscar_dia(base_url, chave, logins, dia, "00:00", ate,
                                                         intervalo=INTERVALO_MIN), rotulo)
            conferir_consistencia(dia, diario, horario)
        if parcial:
            log.info("Dia %s PARCIAL (00:00 até %s): %d registros, %d faixas de horário.",
                     dia, ate, len(diario), len(horario or []))
        else:
            log.info("Dia %s fechado: %d registros, %d faixas de horário.", dia, len(diario), len(horario or []))
        coletas.append((dia, diario, horario))
        time.sleep(0.5)

    # 2) Mescla por mês (upsert por dia), protegendo dias que já tinham dados.
    gravar, total_meses = [], {}
    meses = sorted({(d.year, d.month) for d, _, _ in coletas})
    for ano, mes in meses:
        sufixo = f"{ano}-{mes:02d}"
        arq_dia = PASTA / f"por_atendente_{sufixo}.csv"
        arq_hora = PASTA / f"por_atendente_horario_{sufixo}.csv"
        exist_dia, exist_hora = ler_mes(arq_dia), ler_mes(arq_hora)
        novas_dia, refeitos_dia, novas_hora, refeitos_hora = [], [], [], []
        for dia, diario, horario in coletas:
            if (dia.year, dia.month) != (ano, mes):
                continue
            tinha_dia = any(l["data"] == dia.isoformat() for l in exist_dia)
            if not diario and tinha_dia:
                log.warning("Dia %s: a API devolveu vazio, mas o CSV já tem dados; mantive os dados existentes.", dia)
                continue
            novas_dia += diario
            refeitos_dia.append(dia)
            if horario is None:
                continue
            tinha_hora = any(l["data"] == dia.isoformat() for l in exist_hora)
            if not horario and diario and tinha_hora:
                log.warning("Dia %s: detalhe por horário veio vazio; mantive as faixas existentes.", dia)
                continue
            novas_hora += horario
            refeitos_hora.append(dia)
        todas_dia = mesclar(exist_dia, novas_dia, refeitos_dia)
        gravar.append((arq_dia, todas_dia, COLUNAS))
        total_meses[sufixo] = len(todas_dia)
        if refeitos_hora:
            gravar.append((arq_hora, mesclar(exist_hora, novas_hora, refeitos_hora, ("data", "hora", "login")),
                           COLUNAS_HORA))

    ultimo = max(d for d, _ in dias)
    mes_atual = f"{ultimo.year}-{ultimo.month:02d}"
    lista_meses = sorted(set(listar_meses()) | set(total_meses))
    linhas_mes = total_meses.get(mes_atual, len(ler_mes(PASTA / f"por_atendente_{mes_atual}.csv")))
    carimbo = agora.strftime("%Y-%m-%d %H:%M")
    gravar.append((PASTA / "meses.csv", [{"mes": m} for m in lista_meses], ["mes"]))
    gravar.append((PASTA / "ultima_atualizacao.csv",
                   [{"atualizado_em": carimbo, "mes": mes_atual, "linhas": linhas_mes}],
                   ["atualizado_em", "mes", "linhas"]))

    if args.simular:
        for caminho, linhas, _ in gravar:
            log.info("[simulação] %s: %d linhas (nada gravado).", Path(caminho).name, len(linhas))
        for dia, diario, horario in coletas:
            for l in diario:
                log.info("[simulação] %s %-12s ligações=%s conversas=%s", l["data"], l["login"],
                         l["ligacoes_recebidas"], l["conversas_finalizadas"])
        return

    gravar_varios(gravar)
    if revisao:
        estado["revisao_diaria"] = agora.date().isoformat()
    estado["ultima_execucao"] = carimbo
    gravar_estado(estado)
    for caminho, linhas, _ in gravar[:-2]:
        log.info("Gravado %s: %d linhas.", Path(caminho).name, len(linhas))
    log.info("Atualização registrada: %s (%.1f s).", carimbo, time.monotonic() - inicio)


def conferir_consistencia(dia, diario, horario):
    """Só registra: a soma das faixas deveria bater com o total do dia."""
    soma = {}
    for l in horario:
        s = soma.setdefault(l["login"].lower(), [0, 0])
        s[0] += l["ligacoes_recebidas"]
        s[1] += l["conversas_finalizadas"]
    for l in diario:
        s = soma.get(l["login"].lower(), [0, 0])
        if s != [l["ligacoes_recebidas"], l["conversas_finalizadas"]]:
            log.warning("Dia %s, %s: total do dia (%d lig., %d conv.) difere da soma das faixas (%d lig., %d conv.).",
                        dia, l["login"], l["ligacoes_recebidas"], l["conversas_finalizadas"], s[0], s[1])


if __name__ == "__main__":
    sys.exit(main())
