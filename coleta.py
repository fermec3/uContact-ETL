import getpass
import json
import sys
import csv
import calendar
import time
from datetime import date, datetime
from urllib import request, error

    # Verificações de autenticação e conexão com a API
def buscar_json(url, chave):
    pedido = request.Request(url, headers={"Authorization": "Basic " + chave})
    try:
        with request.urlopen(pedido, timeout=30) as resposta:
            texto = resposta.read().decode("utf-8")
    except error.HTTPError as falha:
        if falha.code in (401, 403):
            sys.exit("Erro de autenticação. Verifique a chave da API.")
        if falha.code == 404:
            sys.exit("Erro 404: URL não encontrada. Verifique a URL base.")
        sys.exit(f"A API respondeu com o erro {falha.code}.")
    except (error.URLError, TimeoutError):
        sys.exit("Não consegui conectar: confira a internet e a URL base.")
    return json.loads(texto)

def dias_do_mes(ano, mes):
    quantidade = calendar.monthrange(ano, mes)[1]
    return[date(ano, mes, numero) for numero in range(1, quantidade + 1)]

def buscar_dia(base_url, chave, logins, dia):
    texto_dia = dia.isoformat()
    parametros = (f"?from={texto_dia}%2000:00&to={texto_dia}%2023:59"
                "&agents=" + ",".join(logins) +
                 "&metrics=inCalls,finishedSmsInteractions")
    url = base_url + "/Integra/resources/WFMApi/agents" + parametros
    return buscar_json(url, chave)

def buscar_dia_campanha(base_url, chave, campanha, dia):
    texto_dia = dia.isoformat()
    parametros = (f"?from={texto_dia}%2000:00&to={texto_dia}%2023:59"
                  f"&campaigns=sms-{campanha}")
    url = base_url + "/Integra/resources/WFMApi/campaigns" + parametros
    return buscar_json(url, chave)


# Lê os atendentes de um arquivo CSV e retorna uma lista de dicionários
def ler_atendentes(caminho):
    try: 
        with open(caminho, newline="", encoding="utf-8-sig") as arquivo:
            linhas = list(csv.DictReader(arquivo))
    except FileNotFoundError:
      sys.exit(f"Arquivo {caminho} não encontrado.")
    return [linha for linha in linhas if linha["incluir"].strip().lower() == "sim"]       

# Formatação CSV
def gravar_csv(caminho, linhas, colunas):
    with open(caminho, "w", newline= "", encoding="utf-8-sig") as arquivo:
        escritor = csv.DictWriter(arquivo, fieldnames=colunas, delimiter=";")
        escritor.writeheader()
        escritor.writerows(linhas)

base_url = input("URL base: ").strip().rstrip("/")
if not base_url.startswith("https://"):
    sys.exit("A URL base precisa começar com https://")
chave = getpass.getpass("Chave da API: ").strip()

atendentes = ler_atendentes("atendentes.csv")
logins = [a["login"].strip() for a in atendentes]

ANO, MES = 2026, 11

linhas = []
for dia in dias_do_mes(ANO, MES):
    dados = buscar_dia(base_url, chave, logins, dia)
    for item in dados:
        linhas.append({
            "data": dia.isoformat(),
            "login": item["agent"],
            "ligacoes_recebidas": int(item["data"]["inCalls"]),
            "conversas_finalizadas": int(item["data"]["finishedSmsInteractions"]),
        })
    print(dia, "->", len(dados), "registros")
    time.sleep(0.5)

if not linhas:
    sys.exit("A API não devolveu dados para o mês inteiro.")

nome_arquivo = f"por_atendente_{ANO}-{MES:02d}.csv"
gravar_csv(nome_arquivo, linhas,
           ["data", "login", "ligacoes_recebidas", "conversas_finalizadas"])
print("Arquivo gravado:", nome_arquivo, "-", len(linhas), "linhas")


totais = {}
for linha in linhas:
    login = linha["login"].lower()
    if login not in totais:
        totais[login] = {"ligacoes": 0, "conversas": 0}
    totais[login]["ligacoes"] += linha["ligacoes_recebidas"]
    totais[login]["conversas"] += linha["conversas_finalizadas"]

for atendente in atendentes:
    login = atendente["login"].strip()
    nome = atendente["nome"].strip()
    soma = totais.get(login.lower())
    if soma is None:
        print(nome, "| sem registros no mês")
    else:
        print(nome, "| ligações:", soma["ligacoes"], "| conversas:", soma["conversas"])